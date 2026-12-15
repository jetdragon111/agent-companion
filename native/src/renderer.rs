//! Pure-Rust `wgpu` 2.5D deformable-mesh & particle VFX renderer with Windows DirectComposition
//! per-pixel transparency, tight-bbox textures, selective mipmaps, bbox-cropped CPU `SampleMap`
//! hit-testing, and zero-flicker external `1752x2336` skin hot-swapping.

use crate::manifest::{embedded_layer_png, LayerDef, Manifest};
use crate::math::{
    clamp, mat3_invert, mat3_local_pivot, mat3_mul, mat3_to_wgsl, smoothstep, Mat3, MAT3_IDENTITY,
};
use crate::platform::{hwnd_from_window, DirectCompositionHost};
use crate::rig::{HitResult, LayerPose};
use crate::skins::ExternalSkin;
use crate::vfx::{VfxInstance, VfxSystem, MAX_PARTICLES};
use bytemuck::{Pod, Zeroable};
use std::collections::HashMap;
use std::sync::Arc;
use winit::window::Window;

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct LayerVertex {
    local_pos: [f32; 2],
    tex_coord: [f32; 2],
    bbox_frac: [f32; 2],
    soft_weight: f32,
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct LayerUniforms {
    world_mat: [[f32; 4]; 3],
    inv_mask_mat: [[f32; 4]; 3],
    view_proj: [[f32; 4]; 3],
    mask_rect: [f32; 4],
    deform_params: [f32; 4],
    soft_jiggle: [f32; 4],
    soft_impulse: [f32; 4],
    pattern_bounds: [f32; 4],
    blush_centers: [f32; 4],
    blush_rad_fade: [f32; 4],
    canvas_pivot: [f32; 4],
    texel_pelvis: [f32; 4],
    tint_intensity: [f32; 4],
    scalars_a: [f32; 4],
    scalars_b: [f32; 4],
    flags: [u32; 4],
    rim_color: [f32; 4],
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct VfxUniforms {
    view_proj: [[f32; 4]; 3],
}

pub struct SampleMap {
    pub offset_x: f32,
    pub offset_y: f32,
    pub width: u32,
    pub height: u32,
    pub scale: f32,
    pub channels: u8, // 4 = RGBA (softMuscle), 1 = Alpha-only
    pub data: Vec<u8>,
}

struct GpuLayer {
    def: LayerDef,
    pivot_px: [f32; 2],
    deform_mode: u32,
    pattern_bounds: Option<[f32; 4]>,
    tex_rect: [f32; 4],
    max_mip_lod: f32,
    _texture: wgpu::Texture,
    tex_bind_group: wgpu::BindGroup,
    vbo: wgpu::Buffer,
    ibo: wgpu::Buffer,
    index_count: u32,
    sample_map: SampleMap,
    active_source: String,
    world_mat: Mat3,
    inv_world_mat: Mat3,
}

#[derive(Debug, Clone, Copy)]
pub struct CameraState {
    pub center_x: f32,
    pub center_y: f32,
    pub zoom: f32,
}

pub struct WgpuRenderer {
    pub device: wgpu::Device,
    pub queue: wgpu::Queue,
    pub surface: wgpu::Surface<'static>,
    pub config: wgpu::SurfaceConfiguration,
    pub surface_format: wgpu::TextureFormat,
    #[cfg(windows)]
    dcomp: Option<DirectCompositionHost>,

    layer_pipeline: wgpu::RenderPipeline,
    bloom_pipeline: wgpu::RenderPipeline,
    vfx_alpha_pipeline: wgpu::RenderPipeline,
    vfx_add_pipeline: wgpu::RenderPipeline,

    tex_bgl: wgpu::BindGroupLayout,
    sampler_mip: wgpu::Sampler,
    sampler_linear: wgpu::Sampler,

    uniform_buf: wgpu::Buffer,
    uniform_bg: wgpu::BindGroup,
    uniform_stride: u32,
    uniform_staging: Vec<u8>,

    vfx_uniform_buf: wgpu::Buffer,
    vfx_uniform_bg: wgpu::BindGroup,
    vfx_quad_vbo: wgpu::Buffer,
    vfx_inst_alpha_vbo: wgpu::Buffer,
    vfx_inst_add_vbo: wgpu::Buffer,
    vfx_alpha_scratch: Vec<VfxInstance>,
    vfx_add_scratch: Vec<VfxInstance>,

    pub manifest: Manifest,
    layers: Vec<GpuLayer>,
    layer_index: HashMap<String, usize>,
    eval_order: Vec<usize>,
    pub current_variant: String,

    pub camera: CameraState,
    pub camera_target: CameraState,
    pub suit_smooth: f32,
    pub suit_pattern: f32,
    pub backdrop: String,
    pub rim_color: [f32; 4], // Reserved Track 2 Ambient Rim Lighting uniform

    last_view_proj: Mat3,
    last_inv_view_proj: Mat3,
    pub viewport_w: u32,
    pub viewport_h: u32,
}

const MAX_LAYER_DRAWS: usize = 28;

fn deform_mode_id(mode: &str) -> u32 {
    match mode {
        "torso_breath" => 1,
        "tail_bend" => 2,
        "arm_pendulum" => 3,
        "legs_anchor" => 4,
        "jaw_open" => 5,
        "neck_soft" => 6,
        _ => 0,
    }
}

fn decode_png_rgba(bytes: &[u8]) -> Result<(u32, u32, Vec<u8>), String> {
    let mut decoder = png::Decoder::new(std::io::Cursor::new(bytes));
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = decoder.read_info().map_err(|e| format!("PNG header error: {e}"))?;
    let mut buf = vec![0u8; reader.output_buffer_size().ok_or("PNG buffer size overflow")?];
    let info = reader.next_frame(&mut buf).map_err(|e| format!("PNG decode error: {e}"))?;
    let raw = &buf[..info.buffer_size()];
    let w = info.width;
    let h = info.height;
    let rgba = match info.color_type {
        png::ColorType::Rgba => raw.to_vec(),
        png::ColorType::Rgb => {
            let mut out = Vec::with_capacity((w * h * 4) as usize);
            for c in raw.chunks_exact(3) {
                out.extend_from_slice(&[c[0], c[1], c[2], 255]);
            }
            out
        }
        png::ColorType::GrayscaleAlpha => {
            let mut out = Vec::with_capacity((w * h * 4) as usize);
            for c in raw.chunks_exact(2) {
                out.extend_from_slice(&[c[0], c[0], c[0], c[1]]);
            }
            out
        }
        png::ColorType::Grayscale => {
            let mut out = Vec::with_capacity((w * h * 4) as usize);
            for &g in raw {
                out.extend_from_slice(&[g, g, g, 255]);
            }
            out
        }
        _ => return Err(format!("Unsupported PNG color type: {:?}", info.color_type)),
    };
    Ok((w, h, rgba))
}

fn crop_rgba(src: &[u8], src_w: u32, rx0: u32, ry0: u32, rw: u32, rh: u32) -> Vec<u8> {
    let mut out = vec![0u8; (rw * rh * 4) as usize];
    let sw = src_w as usize;
    let w = rw as usize;
    for y in 0..(rh as usize) {
        let s_start = ((ry0 as usize + y) * sw + rx0 as usize) * 4;
        let d_start = y * w * 4;
        out[d_start..d_start + w * 4].copy_from_slice(&src[s_start..s_start + w * 4]);
    }
    out
}

fn downsample_2x(src: &[u8], w: u32, h: u32) -> (u32, u32, Vec<u8>) {
    let nw = (w / 2).max(1);
    let nh = (h / 2).max(1);
    let mut out = vec![0u8; (nw * nh * 4) as usize];
    for y in 0..nh {
        let sy0 = (y * 2).min(h - 1);
        let sy1 = (sy0 + 1).min(h - 1);
        for x in 0..nw {
            let sx0 = (x * 2).min(w - 1);
            let sx1 = (sx0 + 1).min(w - 1);
            let i00 = ((sy0 * w + sx0) * 4) as usize;
            let i10 = ((sy0 * w + sx1) * 4) as usize;
            let i01 = ((sy1 * w + sx0) * 4) as usize;
            let i11 = ((sy1 * w + sx1) * 4) as usize;
            let dst = ((y * nw + x) * 4) as usize;
            for c in 0..4 {
                let sum = src[i00 + c] as u32
                    + src[i10 + c] as u32
                    + src[i01 + c] as u32
                    + src[i11 + c] as u32;
                out[dst + c] = ((sum + 2) >> 2) as u8;
            }
        }
    }
    (nw, nh, out)
}

fn build_sample_map(rgba: &[u8], w: u32, h: u32, tex_rect: [f32; 4], need_rgba: bool) -> SampleMap {
    let scale = 4u32;
    let sw = ((w + scale / 2) / scale).max(1);
    let sh = ((h + scale / 2) / scale).max(1);
    if need_rgba {
        let mut data = vec![0u8; (sw * sh * 4) as usize];
        for y in 0..sh {
            let sy = (y * scale + scale / 2).min(h - 1);
            for x in 0..sw {
                let sx = (x * scale + scale / 2).min(w - 1);
                let si = ((sy * w + sx) * 4) as usize;
                let di = ((y * sw + x) * 4) as usize;
                data[di..di + 4].copy_from_slice(&rgba[si..si + 4]);
            }
        }
        SampleMap {
            offset_x: tex_rect[0],
            offset_y: tex_rect[1],
            width: sw,
            height: sh,
            scale: scale as f32,
            channels: 4,
            data,
        }
    } else {
        let mut data = vec![0u8; (sw * sh) as usize];
        for y in 0..sh {
            let sy = (y * scale + scale / 2).min(h - 1);
            for x in 0..sw {
                let sx = (x * scale + scale / 2).min(w - 1);
                data[(y * sw + x) as usize] = rgba[((sy * w + sx) * 4 + 3) as usize];
            }
        }
        SampleMap {
            offset_x: tex_rect[0],
            offset_y: tex_rect[1],
            width: sw,
            height: sh,
            scale: scale as f32,
            channels: 1,
            data,
        }
    }
}

fn sample_muscle_softness(
    manifest: &Manifest,
    sm: &SampleMap,
    px: f32,
    py: f32,
    layer_id: &str,
) -> f32 {
    if sm.channels != 4 {
        return 0.0;
    }
    let cfg = &manifest.rig_config.soft_muscle;
    let nx = px / manifest.canvas.width;
    let ny = py / manifest.canvas.height;
    if let Some(b) = cfg.bounds.get(layer_id) {
        if let Some(v) = b.min_norm_y { if ny <= v { return 0.0; } }
        if let Some(v) = b.max_norm_y { if ny >= v { return 0.0; } }
        if let Some(v) = b.min_norm_x { if nx < v { return 0.0; } }
        if let Some(v) = b.max_norm_x { if nx > v { return 0.0; } }
        if let Some(v) = b.min_px_x { if px < v { return 0.0; } }
        if let Some(v) = b.max_px_x { if px > v { return 0.0; } }
    } else {
        if layer_id == "legs_base" && ny >= 0.765 { return 0.0; }
        if (layer_id == "arm_left" || layer_id == "arm_right") && (ny <= 0.285 || ny >= 0.475) { return 0.0; }
        if layer_id == "neck_collar" && (px < 730.0 || px > 1022.0) { return 0.0; }
    }

    let [lum_lo, lum_hi] = cfg.lum_range;
    let [steel_lo, steel_hi] = cfg.cool_steel_range;
    let [ink_lo, ink_hi] = cfg.pure_ink_range;

    let cx = ((px - sm.offset_x) / sm.scale).round() as i32;
    let cy = ((py - sm.offset_y) / sm.scale).round() as i32;
    let radius = 4i32;
    let mut sum_w = 0.0f32;
    let mut sum_soft = 0.0f32;

    for dy in -radius..=radius {
        let sy = cy + dy;
        if sy < 0 || sy >= sm.height as i32 { continue; }
        for dx in -radius..=radius {
            let sx = cx + dx;
            if sx < 0 || sx >= sm.width as i32 { continue; }
            let idx = ((sy as u32 * sm.width + sx as u32) * 4) as usize;
            let a = sm.data[idx + 3];
            if a < 36 { continue; }
            let r = sm.data[idx] as f32;
            let g = sm.data[idx + 1] as f32;
            let b = sm.data[idx + 2] as f32;
            let lum = 0.299 * r + 0.587 * g + 0.114 * b;
            let cool_steel = b - r;
            let dark_score = 1.0 - smoothstep(lum_lo, lum_hi, lum);
            let not_steel = 1.0 - smoothstep(steel_lo, steel_hi, cool_steel);
            let not_ink = smoothstep(ink_lo, ink_hi, lum);
            let soft = dark_score * not_steel * (0.20 + 0.80 * not_ink);
            let w = a as f32 / 255.0;
            sum_soft += soft * w;
            sum_w += w;
        }
    }
    if sum_w > 0.001 { sum_soft / sum_w } else { 0.0 }
}

fn compute_pattern_bounds(manifest: &Manifest, def: &LayerDef) -> [f32; 4] {
    let mut min_x = def.bbox[0];
    let mut min_y = def.bbox[1];
    let mut max_x = def.bbox[2];
    let mut max_y = def.bbox[3];
    if let Some(b) = manifest.rig_config.soft_muscle.bounds.get(&def.id) {
        if let Some(v) = b.min_norm_x { min_x = min_x.max(v * manifest.canvas.width); }
        if let Some(v) = b.max_norm_x { max_x = max_x.min(v * manifest.canvas.width); }
        if let Some(v) = b.min_norm_y { min_y = min_y.max(v * manifest.canvas.height); }
        if let Some(v) = b.max_norm_y { max_y = max_y.min(v * manifest.canvas.height); }
        if let Some(v) = b.min_px_x { min_x = min_x.max(v); }
        if let Some(v) = b.max_px_x { max_x = max_x.min(v); }
    }
    if def.id == "torso_base" {
        min_x = min_x.max(420.0);
        min_y = min_y.max(488.0);
        max_x = max_x.min(1332.0);
        max_y = max_y.min(1560.0);
    }
    [min_x, min_y, max_x, max_y]
}

fn desired_crop_rect(manifest: &Manifest, def: &LayerDef) -> [u32; 4] {
    if let Some(r) = def.crop_rect {
        return r;
    }
    let pad = if def.mesh.soft_muscle { 28.0 } else { 20.0 };
    let cw = manifest.canvas.width as u32;
    let ch = manifest.canvas.height as u32;
    let rx0 = (def.bbox[0].floor() - pad).max(0.0) as u32;
    let ry0 = (def.bbox[1].floor() - pad).max(0.0) as u32;
    let rx1 = ((def.bbox[2].ceil() + 1.0 + pad) as u32).min(cw);
    let ry1 = ((def.bbox[3].ceil() + 1.0 + pad) as u32).min(ch);
    [rx0, ry0, rx1.saturating_sub(rx0).max(1), ry1.saturating_sub(ry0).max(1)]
}

impl WgpuRenderer {
    pub fn new(window: Arc<Window>, manifest: Manifest) -> Result<Self, String> {
        let size = window.inner_size();
        let width = size.width.max(1);
        let height = size.height.max(1);

        // Prefer DirectComposition visual on DX12 for rock-solid per-pixel alpha on Windows 10/11
        #[cfg(windows)]
        let dcomp = hwnd_from_window(&window).and_then(DirectCompositionHost::new);

        let dx12_opts = wgpu::BackendOptions {
            dx12: wgpu::Dx12BackendOptions {
                shader_compiler: wgpu::Dx12Compiler::Fxc,
                ..Default::default()
            },
            ..Default::default()
        };

        let (instance, surface) = {
            #[cfg(windows)]
            if let Some(ref dc) = dcomp {
                let inst = wgpu::Instance::new(wgpu::InstanceDescriptor {
                    backends: wgpu::Backends::DX12,
                    backend_options: dx12_opts.clone(),
                    ..wgpu::InstanceDescriptor::new_without_display_handle()
                });
                let surf = unsafe {
                    inst.create_surface_unsafe(wgpu::SurfaceTargetUnsafe::CompositionVisual(
                        dc.visual_raw(),
                    ))
                };
                match surf {
                    Ok(s) => (inst, s),
                    Err(_) => {
                        let inst2 = wgpu::Instance::new(wgpu::InstanceDescriptor {
                            backends: wgpu::Backends::PRIMARY,
                            backend_options: dx12_opts.clone(),
                            ..wgpu::InstanceDescriptor::new_without_display_handle()
                        });
                        let s2 = inst2
                            .create_surface(window.clone())
                            .map_err(|e| format!("Failed to create wgpu surface: {e}"))?;
                        (inst2, s2)
                    }
                }
            } else {
                let inst = wgpu::Instance::new(wgpu::InstanceDescriptor {
                    backends: wgpu::Backends::PRIMARY,
                    backend_options: dx12_opts.clone(),
                    ..wgpu::InstanceDescriptor::new_without_display_handle()
                });
                let s = inst
                    .create_surface(window.clone())
                    .map_err(|e| format!("Failed to create wgpu surface: {e}"))?;
                (inst, s)
            }
            #[cfg(not(windows))]
            {
                let inst = wgpu::Instance::new(wgpu::InstanceDescriptor {
                    backends: wgpu::Backends::PRIMARY,
                    ..wgpu::InstanceDescriptor::new_without_display_handle()
                });
                let s = inst
                    .create_surface(window.clone())
                    .map_err(|e| format!("Failed to create wgpu surface: {e}"))?;
                (inst, s)
            }
        };

        let adapter = pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
            power_preference: wgpu::PowerPreference::None,
            compatible_surface: Some(&surface),
            force_fallback_adapter: false,
            apply_limit_buckets: false,
        }))
        .map_err(|e| format!("No compatible GPU adapter found: {e:?}"))?;

        let (device, queue) = pollster::block_on(adapter.request_device(&wgpu::DeviceDescriptor {
            label: Some("mecha_shark_device"),
            required_features: wgpu::Features::empty(),
            required_limits: wgpu::Limits::downlevel_defaults().using_resolution(adapter.limits()),
            memory_hints: wgpu::MemoryHints::Manual {
                suballocated_device_memory_block_size: (4 * 1024 * 1024)..(16 * 1024 * 1024),
            },
            ..Default::default()
        }))
        .map_err(|e| format!("Failed to create wgpu device: {e}"))?;

        let caps = surface.get_capabilities(&adapter);
        let surface_format = caps
            .formats
            .iter()
            .copied()
            .find(|f| *f == wgpu::TextureFormat::Bgra8Unorm || *f == wgpu::TextureFormat::Rgba8Unorm)
            .unwrap_or(caps.formats[0]);

        let alpha_mode = if caps.alpha_modes.contains(&wgpu::CompositeAlphaMode::PreMultiplied) {
            wgpu::CompositeAlphaMode::PreMultiplied
        } else if caps.alpha_modes.contains(&wgpu::CompositeAlphaMode::PostMultiplied) {
            wgpu::CompositeAlphaMode::PostMultiplied
        } else {
            caps.alpha_modes[0]
        };

        let present_mode = if caps.present_modes.contains(&wgpu::PresentMode::Fifo) {
            wgpu::PresentMode::Fifo
        } else {
            caps.present_modes[0]
        };

        let config = wgpu::SurfaceConfiguration {
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT,
            format: surface_format,
            color_space: wgpu::SurfaceColorSpace::Auto,
            width,
            height,
            present_mode,
            alpha_mode,
            view_formats: vec![],
            desired_maximum_frame_latency: 1,
        };
        surface.configure(&device, &config);
        #[cfg(windows)]
        if let Some(ref dc) = dcomp {
            dc.commit();
        }

        // Bind group layouts
        let uniform_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("layer_uniform_bgl"),
            entries: &[wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Uniform,
                    has_dynamic_offset: true,
                    min_binding_size: wgpu::BufferSize::new(std::mem::size_of::<LayerUniforms>() as u64),
                },
                count: None,
            }],
        });

        let tex_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("layer_tex_bgl"),
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                    count: None,
                },
            ],
        });

        let layer_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("layer_wgsl"),
            source: wgpu::ShaderSource::Wgsl(include_str!("shaders/layer.wgsl").into()),
        });

        let layer_pipeline_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("layer_pipeline_layout"),
            bind_group_layouts: &[Some(&uniform_bgl), Some(&tex_bgl), Some(&tex_bgl)],
            immediate_size: 0,
        });

        let vertex_layout = wgpu::VertexBufferLayout {
            array_stride: std::mem::size_of::<LayerVertex>() as u64,
            step_mode: wgpu::VertexStepMode::Vertex,
            attributes: &[
                wgpu::VertexAttribute { format: wgpu::VertexFormat::Float32x2, offset: 0, shader_location: 0 },
                wgpu::VertexAttribute { format: wgpu::VertexFormat::Float32x2, offset: 8, shader_location: 1 },
                wgpu::VertexAttribute { format: wgpu::VertexFormat::Float32x2, offset: 16, shader_location: 2 },
                wgpu::VertexAttribute { format: wgpu::VertexFormat::Float32, offset: 24, shader_location: 3 },
            ],
        };

        let make_layer_pipeline = |label: &str, blend: wgpu::BlendState| {
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some(label),
                layout: Some(&layer_pipeline_layout),
                vertex: wgpu::VertexState {
                    module: &layer_shader,
                    entry_point: Some("vs_main"),
                    buffers: &[Some(vertex_layout.clone())],
                    compilation_options: Default::default(),
                },
                fragment: Some(wgpu::FragmentState {
                    module: &layer_shader,
                    entry_point: Some("fs_main"),
                    targets: &[Some(wgpu::ColorTargetState {
                        format: surface_format,
                        blend: Some(blend),
                        write_mask: wgpu::ColorWrites::ALL,
                    })],
                    compilation_options: Default::default(),
                }),
                primitive: wgpu::PrimitiveState {
                    topology: wgpu::PrimitiveTopology::TriangleList,
                    ..Default::default()
                },
                depth_stencil: None,
                multisample: wgpu::MultisampleState::default(),
                multiview_mask: None,
                cache: None,
            })
        };

        let layer_pipeline = make_layer_pipeline("layer_pipeline", wgpu::BlendState::PREMULTIPLIED_ALPHA_BLENDING);
        let bloom_pipeline = make_layer_pipeline(
            "bloom_pipeline",
            wgpu::BlendState {
                color: wgpu::BlendComponent {
                    src_factor: wgpu::BlendFactor::One,
                    dst_factor: wgpu::BlendFactor::One,
                    operation: wgpu::BlendOperation::Add,
                },
                alpha: wgpu::BlendComponent {
                    src_factor: wgpu::BlendFactor::Zero,
                    dst_factor: wgpu::BlendFactor::One,
                    operation: wgpu::BlendOperation::Add,
                },
            },
        );

        // VFX pipelines
        let vfx_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("vfx_uniform_bgl"),
            entries: &[wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::VERTEX,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Uniform,
                    has_dynamic_offset: false,
                    min_binding_size: wgpu::BufferSize::new(std::mem::size_of::<VfxUniforms>() as u64),
                },
                count: None,
            }],
        });

        let vfx_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("vfx_wgsl"),
            source: wgpu::ShaderSource::Wgsl(include_str!("shaders/vfx.wgsl").into()),
        });

        let vfx_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("vfx_layout"),
            bind_group_layouts: &[Some(&vfx_bgl)],
            immediate_size: 0,
        });

        let vfx_buffers = [
            Some(wgpu::VertexBufferLayout {
                array_stride: 8,
                step_mode: wgpu::VertexStepMode::Vertex,
                attributes: &[wgpu::VertexAttribute { format: wgpu::VertexFormat::Float32x2, offset: 0, shader_location: 0 }],
            }),
            Some(wgpu::VertexBufferLayout {
                array_stride: std::mem::size_of::<VfxInstance>() as u64,
                step_mode: wgpu::VertexStepMode::Instance,
                attributes: &[
                    wgpu::VertexAttribute { format: wgpu::VertexFormat::Float32x2, offset: 0, shader_location: 1 },
                    wgpu::VertexAttribute { format: wgpu::VertexFormat::Float32x2, offset: 8, shader_location: 2 },
                    wgpu::VertexAttribute { format: wgpu::VertexFormat::Float32, offset: 16, shader_location: 3 },
                    wgpu::VertexAttribute { format: wgpu::VertexFormat::Float32, offset: 20, shader_location: 4 },
                    wgpu::VertexAttribute { format: wgpu::VertexFormat::Float32x4, offset: 24, shader_location: 5 },
                ],
            }),
        ];

        let make_vfx_pipeline = |label: &str, blend: wgpu::BlendState| {
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some(label),
                layout: Some(&vfx_layout),
                vertex: wgpu::VertexState {
                    module: &vfx_shader,
                    entry_point: Some("vs_main"),
                    buffers: &vfx_buffers,
                    compilation_options: Default::default(),
                },
                fragment: Some(wgpu::FragmentState {
                    module: &vfx_shader,
                    entry_point: Some("fs_main"),
                    targets: &[Some(wgpu::ColorTargetState {
                        format: surface_format,
                        blend: Some(blend),
                        write_mask: wgpu::ColorWrites::ALL,
                    })],
                    compilation_options: Default::default(),
                }),
                primitive: wgpu::PrimitiveState::default(),
                depth_stencil: None,
                multisample: wgpu::MultisampleState::default(),
                multiview_mask: None,
                cache: None,
            })
        };

        let vfx_alpha_pipeline = make_vfx_pipeline("vfx_alpha", wgpu::BlendState::PREMULTIPLIED_ALPHA_BLENDING);
        let vfx_add_pipeline = make_vfx_pipeline(
            "vfx_add",
            wgpu::BlendState {
                color: wgpu::BlendComponent {
                    src_factor: wgpu::BlendFactor::One,
                    dst_factor: wgpu::BlendFactor::One,
                    operation: wgpu::BlendOperation::Add,
                },
                alpha: wgpu::BlendComponent {
                    src_factor: wgpu::BlendFactor::One,
                    dst_factor: wgpu::BlendFactor::OneMinusSrcAlpha,
                    operation: wgpu::BlendOperation::Add,
                },
            },
        );

        let sampler_mip = device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("layer_sampler_mip"),
            address_mode_u: wgpu::AddressMode::ClampToEdge,
            address_mode_v: wgpu::AddressMode::ClampToEdge,
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            mipmap_filter: wgpu::MipmapFilterMode::Linear,
            ..Default::default()
        });
        let sampler_linear = device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("layer_sampler_linear"),
            address_mode_u: wgpu::AddressMode::ClampToEdge,
            address_mode_v: wgpu::AddressMode::ClampToEdge,
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            mipmap_filter: wgpu::MipmapFilterMode::Nearest,
            ..Default::default()
        });

        let align = device.limits().min_uniform_buffer_offset_alignment.max(256);
        let raw_size = std::mem::size_of::<LayerUniforms>() as u32;
        let uniform_stride = ((raw_size + align - 1) / align) * align;
        let uniform_total = (uniform_stride as usize) * MAX_LAYER_DRAWS;
        let uniform_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("layer_uniform_buf"),
            size: uniform_total as u64,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let uniform_bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("layer_uniform_bg"),
            layout: &uniform_bgl,
            entries: &[wgpu::BindGroupEntry {
                binding: 0,
                resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                    buffer: &uniform_buf,
                    offset: 0,
                    size: wgpu::BufferSize::new(raw_size as u64),
                }),
            }],
        });

        let vfx_uniform_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("vfx_uniform_buf"),
            size: std::mem::size_of::<VfxUniforms>() as u64,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let vfx_uniform_bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("vfx_uniform_bg"),
            layout: &vfx_bgl,
            entries: &[wgpu::BindGroupEntry {
                binding: 0,
                resource: vfx_uniform_buf.as_entire_binding(),
            }],
        });

        let quad_verts: [f32; 12] = [-1.0, -1.0, 1.0, -1.0, -1.0, 1.0, 1.0, -1.0, 1.0, 1.0, -1.0, 1.0];
        let vfx_quad_vbo = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("vfx_quad_vbo"),
            size: std::mem::size_of_val(&quad_verts) as u64,
            usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        queue.write_buffer(&vfx_quad_vbo, 0, bytemuck::cast_slice(&quad_verts));

        let inst_bytes = (MAX_PARTICLES * std::mem::size_of::<VfxInstance>()) as u64;
        let vfx_inst_alpha_vbo = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("vfx_inst_alpha"),
            size: inst_bytes,
            usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let vfx_inst_add_vbo = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("vfx_inst_add"),
            size: inst_bytes,
            usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });

        let init_cam = manifest
            .camera_presets
            .get("upper")
            .or_else(|| manifest.camera_presets.get("full"))
            .map(|p| CameraState { center_x: p.center_x, center_y: p.center_y, zoom: p.zoom })
            .unwrap_or(CameraState { center_x: 0.5, center_y: 0.305, zoom: 1.85 });

        let mut renderer = Self {
            device,
            queue,
            surface,
            config,
            surface_format,
            #[cfg(windows)]
            dcomp,
            layer_pipeline,
            bloom_pipeline,
            vfx_alpha_pipeline,
            vfx_add_pipeline,
            tex_bgl,
            sampler_mip,
            sampler_linear,
            uniform_buf,
            uniform_bg,
            uniform_stride,
            uniform_staging: vec![0u8; uniform_total],
            vfx_uniform_buf,
            vfx_uniform_bg,
            vfx_quad_vbo,
            vfx_inst_alpha_vbo,
            vfx_inst_add_vbo,
            vfx_alpha_scratch: Vec::with_capacity(MAX_PARTICLES),
            vfx_add_scratch: Vec::with_capacity(MAX_PARTICLES),
            manifest,
            layers: Vec::new(),
            layer_index: HashMap::new(),
            eval_order: Vec::new(),
            current_variant: "standard".to_string(),
            camera: init_cam,
            camera_target: init_cam,
            suit_smooth: 0.78,
            suit_pattern: 0.65,
            backdrop: "transparent".to_string(),
            rim_color: [0.0; 4],
            last_view_proj: MAT3_IDENTITY,
            last_inv_view_proj: MAT3_IDENTITY,
            viewport_w: width,
            viewport_h: height,
        };

        renderer.load_embedded_layers()?;
        Ok(renderer)
    }

    fn upload_layer_resources(
        &self,
        def: &LayerDef,
        png_bytes: &[u8],
    ) -> Result<(wgpu::Texture, wgpu::BindGroup, wgpu::Buffer, wgpu::Buffer, u32, SampleMap, [f32; 4], f32), String> {
        let (raw_w, raw_h, raw_rgba) = decode_png_rgba(png_bytes)?;
        let desired = desired_crop_rect(&self.manifest, def);
        let cw = self.manifest.canvas.width as u32;
        let ch = self.manifest.canvas.height as u32;

        let (tex_w, tex_h, rgba, tex_rect) = if raw_w == desired[2] && raw_h == desired[3] {
            (raw_w, raw_h, raw_rgba, [desired[0] as f32, desired[1] as f32, desired[2] as f32, desired[3] as f32])
        } else if raw_w == cw && raw_h == ch {
            let cropped = crop_rgba(&raw_rgba, raw_w, desired[0], desired[1], desired[2], desired[3]);
            (desired[2], desired[3], cropped, [desired[0] as f32, desired[1] as f32, desired[2] as f32, desired[3] as f32])
        } else {
            (raw_w, raw_h, raw_rgba, [0.0, 0.0, self.manifest.canvas.width, self.manifest.canvas.height])
        };

        let is_mask = self.manifest.layers.iter().any(|l| l.clip_mask.as_deref() == Some(&def.id));
        let need_mip = !is_mask && (def.mesh.soft_muscle || tex_w.max(tex_h) >= 160);
        let mip_levels = if need_mip {
            let max_dim = tex_w.max(tex_h);
            ((max_dim as f32).log2().floor() as u32 + 1).min(4)
        } else {
            1
        };

        let texture = self.device.create_texture(&wgpu::TextureDescriptor {
            label: Some(&def.id),
            size: wgpu::Extent3d { width: tex_w, height: tex_h, depth_or_array_layers: 1 },
            mip_level_count: mip_levels,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });

        let sample_map = build_sample_map(&rgba, tex_w, tex_h, tex_rect, def.mesh.soft_muscle);

        // Upload base level + optional CPU box-filter mip levels (drops temporary buffers immediately)
        let mut cur_w = tex_w;
        let mut cur_h = tex_h;
        let mut cur_data = rgba;
        for level in 0..mip_levels {
            self.queue.write_texture(
                wgpu::TexelCopyTextureInfo {
                    texture: &texture,
                    mip_level: level,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                &cur_data,
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(cur_w * 4),
                    rows_per_image: Some(cur_h),
                },
                wgpu::Extent3d { width: cur_w, height: cur_h, depth_or_array_layers: 1 },
            );
            if level + 1 < mip_levels {
                let (nw, nh, next_data) = downsample_2x(&cur_data, cur_w, cur_h);
                cur_w = nw;
                cur_h = nh;
                cur_data = next_data;
            }
        }

        let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
        let samp = if mip_levels > 1 { &self.sampler_mip } else { &self.sampler_linear };
        let bind_group = self.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some(&def.id),
            layout: &self.tex_bgl,
            entries: &[
                wgpu::BindGroupEntry { binding: 0, resource: wgpu::BindingResource::TextureView(&view) },
                wgpu::BindGroupEntry { binding: 1, resource: wgpu::BindingResource::Sampler(samp) },
            ],
        });

        let (vbo, ibo, index_count) = self.build_grid_mesh(def, &sample_map, tex_rect);
        // Submit & reclaim staging upload buffer immediately per layer so upload heap stays small (~4 MB)
        self.queue.submit([]);
        let _ = self.device.poll(wgpu::PollType::wait_indefinitely());
        Ok((texture, bind_group, vbo, ibo, index_count, sample_map, tex_rect, (mip_levels - 1) as f32))
    }

    fn build_grid_mesh(&self, def: &LayerDef, sample_map: &SampleMap, tex_rect: [f32; 4]) -> (wgpu::Buffer, wgpu::Buffer, u32) {
        let cols = def.mesh.cols.max(1);
        let rows = def.mesh.rows.max(1);
        let pad = 16.0;
        let x0 = (def.bbox[0] - pad).max(0.0);
        let y0 = (def.bbox[1] - pad).max(0.0);
        let x1 = (def.bbox[2] + pad).min(self.manifest.canvas.width);
        let y1 = (def.bbox[3] + pad).min(self.manifest.canvas.height);
        let [rx0, ry0, rw, rh] = tex_rect;
        let rw = rw.max(1.0);
        let rh = rh.max(1.0);

        let mut verts = Vec::with_capacity(((cols + 1) * (rows + 1)) as usize);
        for r in 0..=rows {
            let fy = r as f32 / rows as f32;
            let py = y0 + (y1 - y0) * fy;
            let v = (py - ry0) / rh;
            for c in 0..=cols {
                let fx = c as f32 / cols as f32;
                let px = x0 + (x1 - x0) * fx;
                let u = (px - rx0) / rw;
                let sw = if def.mesh.soft_muscle {
                    sample_muscle_softness(&self.manifest, sample_map, px, py, &def.id)
                } else {
                    0.0
                };
                verts.push(LayerVertex {
                    local_pos: [px, py],
                    tex_coord: [u, v],
                    bbox_frac: [fx, fy],
                    soft_weight: sw,
                });
            }
        }

        let mut indices: Vec<u16> = Vec::with_capacity((cols * rows * 6) as usize);
        let stride = (cols + 1) as u16;
        for r in 0..(rows as u16) {
            for c in 0..(cols as u16) {
                let i0 = r * stride + c;
                let i1 = i0 + 1;
                let i2 = i0 + stride;
                let i3 = i2 + 1;
                indices.extend_from_slice(&[i0, i1, i2, i1, i3, i2]);
            }
        }

        let vbo = self.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("mesh_vbo"),
            size: (verts.len() * std::mem::size_of::<LayerVertex>()) as u64,
            usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        self.queue.write_buffer(&vbo, 0, bytemuck::cast_slice(&verts));

        let ibo = self.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("mesh_ibo"),
            size: (indices.len() * std::mem::size_of::<u16>()) as u64,
            usage: wgpu::BufferUsages::INDEX | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        self.queue.write_buffer(&ibo, 0, bytemuck::cast_slice(&indices));

        (vbo, ibo, indices.len() as u32)
    }

    fn load_embedded_layers(&mut self) -> Result<(), String> {
        let mut sorted = self.manifest.layers.clone();
        sorted.sort_by_key(|l| l.z);

        self.layers.clear();
        self.layer_index.clear();

        for def in sorted {
            let png = embedded_layer_png(&def.id)
                .ok_or_else(|| format!("Missing embedded layer PNG: {}", def.id))?;
            let (texture, tex_bind_group, vbo, ibo, index_count, sample_map, tex_rect, max_mip_lod) =
                self.upload_layer_resources(&def, png)?;
            let idx = self.layers.len();
            self.layer_index.insert(def.id.clone(), idx);
            let pattern_bounds = if def.mesh.soft_muscle {
                Some(compute_pattern_bounds(&self.manifest, &def))
            } else {
                None
            };
            self.layers.push(GpuLayer {
                pivot_px: [
                    def.pivot[0] * self.manifest.canvas.width,
                    def.pivot[1] * self.manifest.canvas.height,
                ],
                deform_mode: deform_mode_id(&def.mesh.mode),
                pattern_bounds,
                tex_rect,
                max_mip_lod,
                _texture: texture,
                tex_bind_group,
                vbo,
                ibo,
                index_count,
                sample_map,
                active_source: "embedded".to_string(),
                world_mat: MAT3_IDENTITY,
                inv_world_mat: MAT3_IDENTITY,
                def,
            });
        }

        // Build topological parent-first evaluation order
        let mut visited = vec![false; self.layers.len()];
        let mut order = Vec::with_capacity(self.layers.len());
        fn visit(
            idx: usize,
            layers: &[GpuLayer],
            map: &HashMap<String, usize>,
            visited: &mut [bool],
            order: &mut Vec<usize>,
        ) {
            if visited[idx] { return; }
            if let Some(ref pid) = layers[idx].def.parent {
                if let Some(&pidx) = map.get(pid) {
                    visit(pidx, layers, map, visited, order);
                }
            }
            visited[idx] = true;
            order.push(idx);
        }
        for i in 0..self.layers.len() {
            visit(i, &self.layers, &self.layer_index, &mut visited, &mut order);
        }
        self.eval_order = order;
        Ok(())
    }

    /// Hot-swap active character variant using standard embedded layers or external `1752x2336` skin pack PNGs.
    pub fn apply_variant(&mut self, variant_id: &str, skins: &[ExternalSkin], force: bool) -> bool {
        let target_skin = if variant_id == "standard" {
            None
        } else {
            skins.iter().find(|s| s.id == variant_id)
        };
        if variant_id != "standard" && target_skin.is_none() {
            return false;
        }

        for i in 0..self.layers.len() {
            let layer_id = self.layers[i].def.id.clone();
            let (source_tag, png_bytes_owned) = if let Some(skin) = target_skin {
                if let Some(url) = skin.layers.get(&layer_id) {
                    if let Some(path) = crate::skins::resolve_skin_png(&skin.id, &format!("{layer_id}.png")) {
                        match std::fs::read(&path) {
                            Ok(bytes) => (url.clone(), Some(bytes)),
                            Err(_) => ("embedded".to_string(), None),
                        }
                    } else {
                        ("embedded".to_string(), None)
                    }
                } else {
                    ("embedded".to_string(), None)
                }
            } else {
                ("embedded".to_string(), None)
            };

            if !force && self.layers[i].active_source == source_tag {
                continue;
            }

            let def = self.layers[i].def.clone();
            let upload_res = if let Some(ref bytes) = png_bytes_owned {
                self.upload_layer_resources(&def, bytes)
            } else if let Some(emb) = embedded_layer_png(&layer_id) {
                self.upload_layer_resources(&def, emb)
            } else {
                continue;
            };

            if let Ok((tex, bg, vbo, ibo, count, sm, rect, max_lod)) = upload_res {
                let l = &mut self.layers[i];
                l._texture = tex;
                l.tex_bind_group = bg;
                l.vbo = vbo;
                l.ibo = ibo;
                l.index_count = count;
                l.sample_map = sm;
                l.tex_rect = rect;
                l.max_mip_lod = max_lod;
                l.active_source = source_tag;
            }
        }

        self.current_variant = variant_id.to_string();
        true
    }

    pub fn resize(&mut self, width: u32, height: u32) {
        if width == 0 || height == 0 {
            return;
        }
        if self.viewport_w == width && self.viewport_h == height {
            return;
        }
        self.viewport_w = width;
        self.viewport_h = height;
        self.config.width = width;
        self.config.height = height;
        self.surface.configure(&self.device, &self.config);
        #[cfg(windows)]
        if let Some(ref dc) = self.dcomp {
            dc.commit();
        }
    }

    pub fn set_camera_preset(&mut self, name: &str, immediate: bool) {
        if let Some(p) = self.manifest.camera_presets.get(name) {
            self.camera_target = CameraState { center_x: p.center_x, center_y: p.center_y, zoom: p.zoom };
            if immediate {
                self.camera = self.camera_target;
            }
        }
    }

    pub fn set_camera_view(&mut self, cx: f32, cy: f32, zoom: f32, immediate: bool) {
        self.camera_target = CameraState {
            center_x: clamp(cx, 0.04, 0.96),
            center_y: clamp(cy, 0.02, 0.98),
            zoom: clamp(zoom, 0.5, 6.0),
        };
        if immediate {
            self.camera = self.camera_target;
        }
    }

    pub fn pan_camera(&mut self, dx_norm: f32, dy_norm: f32) {
        self.camera_target.center_x = clamp(self.camera_target.center_x - dx_norm / self.camera_target.zoom, 0.04, 0.96);
        self.camera_target.center_y = clamp(self.camera_target.center_y - dy_norm / self.camera_target.zoom, 0.02, 0.98);
    }

    pub fn zoom_camera(&mut self, factor: f32) {
        self.camera_target.zoom = clamp(self.camera_target.zoom * factor, 0.5, 6.0);
    }

    pub fn is_camera_settling(&self) -> bool {
        (self.camera.zoom - self.camera_target.zoom).abs() > 0.002
            || (self.camera.center_x - self.camera_target.center_x).abs() > 0.001
            || (self.camera.center_y - self.camera_target.center_y).abs() > 0.001
    }

    fn compute_view_proj(&self) -> Mat3 {
        let vw = self.viewport_w.max(1) as f32;
        let vh = self.viewport_h.max(1) as f32;
        let view_aspect = vw / vh;
        let cw = self.manifest.canvas.width;
        let ch = self.manifest.canvas.height;
        let char_aspect = cw / ch;

        let margin = 1.04;
        let (half_w, half_h) = if view_aspect >= char_aspect {
            let hh = (ch * margin * 0.5) / self.camera.zoom;
            (hh * view_aspect, hh)
        } else {
            let hw = (cw * margin * 0.5) / self.camera.zoom;
            (hw, hw / view_aspect)
        };

        let cx = self.camera.center_x * cw;
        let cy = self.camera.center_y * ch;
        let sx = 1.0 / half_w;
        let sy = -1.0 / half_h;
        let tx = -cx * sx;
        let ty = -cy * sy;
        [sx, 0.0, 0.0, 0.0, sy, 0.0, tx, ty, 1.0]
    }

    pub fn screen_to_canvas(&self, phys_x: f32, phys_y: f32) -> (f32, f32) {
        let vw = self.viewport_w.max(1) as f32;
        let vh = self.viewport_h.max(1) as f32;
        let ndc_x = (phys_x / vw) * 2.0 - 1.0;
        let ndc_y = 1.0 - (phys_y / vh) * 2.0;
        let m = &self.last_inv_view_proj;
        let px = m[0] * ndc_x + m[3] * ndc_y + m[6];
        let py = m[1] * ndc_x + m[4] * ndc_y + m[7];
        (px, py)
    }

    pub fn is_opaque_at(&self, phys_x: f32, phys_y: f32, poses: &HashMap<String, LayerPose>, thresh: u8) -> bool {
        let (px, py) = self.screen_to_canvas(phys_x, phys_y);
        if px < 0.0 || px > self.manifest.canvas.width || py < 0.0 || py > self.manifest.canvas.height {
            return false;
        }
        for layer in self.layers.iter().rev() {
            if let Some(p) = poses.get(&layer.def.id) {
                if p.opacity <= 0.02 { continue; }
            }
            let m = &layer.inv_world_mat;
            let lx = m[0] * px + m[3] * py + m[6];
            let ly = m[1] * px + m[4] * py + m[7];
            let sm = &layer.sample_map;
            let sx = ((lx - sm.offset_x) / sm.scale).round() as i32;
            let sy = ((ly - sm.offset_y) / sm.scale).round() as i32;
            if sx < 0 || sx >= sm.width as i32 || sy < 0 || sy >= sm.height as i32 {
                continue;
            }
            let idx = (sy as u32 * sm.width + sx as u32) as usize;
            let a = if sm.channels == 1 { sm.data[idx] } else { sm.data[idx * 4 + 3] };
            if a >= thresh {
                return true;
            }
        }
        false
    }

    pub fn hit_test_point(&self, phys_x: f32, phys_y: f32, poses: &HashMap<String, LayerPose>) -> Option<HitResult> {
        let (px, py) = self.screen_to_canvas(phys_x, phys_y);
        let cw = self.manifest.canvas.width;
        let ch = self.manifest.canvas.height;
        if px < 0.0 || px > cw || py < 0.0 || py > ch {
            return None;
        }

        let mut hit_idx: Option<usize> = None;
        let mut local_x = px;
        let mut local_y = py;

        for (i, layer) in self.layers.iter().enumerate().rev() {
            if let Some(p) = poses.get(&layer.def.id) {
                if p.opacity <= 0.02 { continue; }
            }
            let m = &layer.inv_world_mat;
            let lx = m[0] * px + m[3] * py + m[6];
            let ly = m[1] * px + m[4] * py + m[7];
            let sm = &layer.sample_map;
            let sx = ((lx - sm.offset_x) / sm.scale).round() as i32;
            let sy = ((ly - sm.offset_y) / sm.scale).round() as i32;
            if sx < 0 || sx >= sm.width as i32 || sy < 0 || sy >= sm.height as i32 {
                continue;
            }
            let idx = (sy as u32 * sm.width + sx as u32) as usize;
            let a = if sm.channels == 1 { sm.data[idx] } else { sm.data[idx * 4 + 3] };
            if a >= 36 {
                hit_idx = Some(i);
                local_x = lx;
                local_y = ly;
                break;
            }
        }

        let layer = &self.layers[hit_idx?];
        let norm_x = local_x / cw;
        let norm_y = local_y / ch;
        let muscle_soft = if layer.def.mesh.soft_muscle {
            sample_muscle_softness(&self.manifest, &layer.sample_map, local_x, local_y, &layer.def.id)
        } else {
            0.0
        };

        let sp = &self.manifest.rig_config.hit_zone_splits;
        let id = layer.def.id.as_str();
        let zone = if id == "dorsal_fin" {
            "dorsal_fin"
        } else if id == "head_base"
            || id.starts_with("brow_")
            || id.starts_with("eye_")
            || id.starts_with("eyelid_")
            || id == "jaw_lower"
            || id == "mouth_inner"
        {
            "head"
        } else if id == "neck_collar" {
            "neck"
        } else if id == "arm_left" {
            if norm_y >= sp.arm_hand_norm_y { "hand_left" } else { "arm_left" }
        } else if id == "arm_right" {
            if norm_y >= sp.arm_hand_norm_y { "hand_right" } else { "arm_right" }
        } else if id == "tail_back" {
            "tail"
        } else if id == "torso_base" {
            if norm_y < sp.torso_chest_norm_y {
                "chest"
            } else if norm_y < sp.torso_abs_norm_y {
                "abs"
            } else {
                "pelvis"
            }
        } else if id == "legs_base" {
            if norm_y < sp.legs_pelvis_norm_y {
                "pelvis"
            } else if norm_y < sp.legs_thighs_norm_y {
                "thighs"
            } else {
                "feet"
            }
        } else {
            "chest"
        };

        let material = if zone == "tail" {
            "tail"
        } else if zone != "feet"
            && zone != "hand_left"
            && zone != "hand_right"
            && muscle_soft >= self.manifest.rig_config.soft_muscle.threshold
        {
            "muscle"
        } else {
            "armor"
        };

        let pad = 16.0;
        let bx0 = (layer.def.bbox[0] - pad).max(0.0);
        let by0 = (layer.def.bbox[1] - pad).max(0.0);
        let bx1 = (layer.def.bbox[2] + pad).min(cw);
        let by1 = (layer.def.bbox[3] + pad).min(ch);
        let frac_x = clamp((local_x - bx0) / (bx1 - bx0).max(1.0), 0.0, 1.0);
        let frac_y = clamp((local_y - by0) / (by1 - by0).max(1.0), 0.0, 1.0);

        Some(HitResult {
            zone: zone.to_string(),
            layer_id: layer.def.id.clone(),
            material: material.to_string(),
            x: local_x,
            y: local_y,
            norm_x,
            norm_y,
            frac_x,
            frac_y,
        })
    }

    pub fn update_hierarchy_and_camera(&mut self, dt: f32, poses: &HashMap<String, LayerPose>) {
        let k = 1.0 - (-8.5 * dt.min(0.05)).exp();
        self.camera.center_x += (self.camera_target.center_x - self.camera.center_x) * k;
        self.camera.center_y += (self.camera_target.center_y - self.camera.center_y) * k;
        self.camera.zoom += (self.camera_target.zoom - self.camera.zoom) * k;

        let default_pose = LayerPose::default();
        for &idx in &self.eval_order {
            let parent_world = self.layers[idx]
                .def
                .parent
                .as_ref()
                .and_then(|pid| self.layer_index.get(pid))
                .map(|&pidx| self.layers[pidx].world_mat);
            let p = poses.get(&self.layers[idx].def.id).unwrap_or(&default_pose);
            let piv = self.layers[idx].pivot_px;
            let local = mat3_local_pivot(piv[0], piv[1], p.tx, p.ty, p.rot, p.sx, p.sy);
            let world = match parent_world {
                Some(pw) => mat3_mul(&pw, &local),
                None => local,
            };
            self.layers[idx].world_mat = world;
            self.layers[idx].inv_world_mat = mat3_invert(&world);
        }

        self.last_view_proj = self.compute_view_proj();
        self.last_inv_view_proj = mat3_invert(&self.last_view_proj);
    }

    /// Returns `true` if the surface should be reconfigured (Outdated/Lost).
    pub fn render_frame<F>(
        &mut self,
        poses: &HashMap<String, LayerPose>,
        vfx: &VfxSystem,
        mut draw_egui: F,
    ) -> bool
    where
        F: FnMut(&wgpu::Device, &wgpu::Queue, &mut wgpu::CommandEncoder, &wgpu::TextureView),
    {
        let output = match self.surface.get_current_texture() {
            wgpu::CurrentSurfaceTexture::Success(tex)
            | wgpu::CurrentSurfaceTexture::Suboptimal(tex) => tex,
            wgpu::CurrentSurfaceTexture::Outdated | wgpu::CurrentSurfaceTexture::Lost => {
                return true;
            }
            wgpu::CurrentSurfaceTexture::Timeout
            | wgpu::CurrentSurfaceTexture::Occluded
            | wgpu::CurrentSurfaceTexture::Validation => {
                return false;
            }
        };
        let view = output.texture.create_view(&wgpu::TextureViewDescriptor::default());

        let vp_wgsl = mat3_to_wgsl(&self.last_view_proj);
        let blush = &self.manifest.rig_config.blush;
        let cw = self.manifest.canvas.width;
        let ch = self.manifest.canvas.height;
        let default_pose = LayerPose::default();

        // Collect draw commands and pack uniform staging buffer in one pass
        struct DrawCmd {
            layer_idx: usize,
            mask_idx: usize,
            uniform_offset: u32,
            is_bloom: bool,
        }
        let mut cmds: Vec<DrawCmd> = Vec::with_capacity(22);
        let mut slot: usize = 0;

        for (i, layer) in self.layers.iter().enumerate() {
            let p = poses.get(&layer.def.id).unwrap_or(&default_pose);
            if p.opacity <= 0.004 || slot >= MAX_LAYER_DRAWS {
                continue;
            }

            let mask_idx = layer
                .def
                .clip_mask
                .as_ref()
                .and_then(|mid| self.layer_index.get(mid).copied());
            let (use_mask, inv_mask_mat, mask_rect, bound_mask_idx) = if let Some(mi) = mask_idx {
                (1u32, mat3_to_wgsl(&self.layers[mi].inv_world_mat), self.layers[mi].tex_rect, mi)
            } else {
                (0u32, mat3_to_wgsl(&MAT3_IDENTITY), [0.0, 0.0, cw, ch], i)
            };

            let is_torso = layer.def.id == "torso_base";
            let has_pattern = layer.def.mesh.soft_muscle;
            let pattern_bounds = layer.pattern_bounds.unwrap_or([0.0; 4]);
            let groin_scale = if is_torso && self.current_variant != "standard" { 0.42 } else { 1.0 };

            let uni = LayerUniforms {
                world_mat: mat3_to_wgsl(&layer.world_mat),
                inv_mask_mat,
                view_proj: vp_wgsl,
                mask_rect,
                deform_params: p.deform_params,
                soft_jiggle: p.soft_jiggle,
                soft_impulse: p.soft_impulse,
                pattern_bounds,
                blush_centers: [blush.right_center[0], blush.right_center[1], blush.left_center[0], blush.left_center[1]],
                blush_rad_fade: [blush.radius[0], blush.radius[1], blush.mouth_fade_y[0], blush.mouth_fade_y[1]],
                canvas_pivot: [cw, ch, layer.pivot_px[0], layer.pivot_px[1]],
                texel_pelvis: [1.0 / layer.tex_rect[2].max(1.0), 1.0 / layer.tex_rect[3].max(1.0), p.pelvis_soft[0], p.pelvis_soft[1]],
                tint_intensity: [p.tint[0], p.tint[1], p.tint[2], p.intensity],
                scalars_a: [
                    p.opacity,
                    p.blush,
                    if is_torso { self.suit_smooth } else { 0.0 },
                    if has_pattern { self.suit_pattern } else { 0.0 },
                ],
                scalars_b: [groin_scale, if is_torso { 1.0 } else { 0.0 }, layer.max_mip_lod, 0.0],
                flags: [layer.deform_mode, use_mask, 0, 0],
                rim_color: self.rim_color,
            };

            let off = slot * self.uniform_stride as usize;
            let bytes = bytemuck::bytes_of(&uni);
            self.uniform_staging[off..off + bytes.len()].copy_from_slice(bytes);
            cmds.push(DrawCmd { layer_idx: i, mask_idx: bound_mask_idx, uniform_offset: off as u32, is_bloom: false });
            slot += 1;

            if layer.def.emissive && p.bloom > 0.01 && slot < MAX_LAYER_DRAWS {
                let bloom_local = mat3_local_pivot(
                    layer.pivot_px[0],
                    layer.pivot_px[1],
                    p.tx,
                    p.ty,
                    p.rot,
                    p.sx * 1.24,
                    p.sy * 1.24,
                );
                let bloom_world = layer
                    .def
                    .parent
                    .as_ref()
                    .and_then(|pid| self.layer_index.get(pid))
                    .map(|&pidx| mat3_mul(&self.layers[pidx].world_mat, &bloom_local))
                    .unwrap_or(bloom_local);

                let mut bloom_uni = uni;
                bloom_uni.world_mat = mat3_to_wgsl(&bloom_world);
                bloom_uni.tint_intensity[3] = p.intensity * 0.95;
                bloom_uni.scalars_a[0] = p.opacity * p.bloom;
                bloom_uni.scalars_a[2] = 0.0;
                bloom_uni.scalars_a[3] = 0.0;
                bloom_uni.flags[2] = 1;

                let boff = slot * self.uniform_stride as usize;
                let bbytes = bytemuck::bytes_of(&bloom_uni);
                self.uniform_staging[boff..boff + bbytes.len()].copy_from_slice(bbytes);
                cmds.push(DrawCmd { layer_idx: i, mask_idx: bound_mask_idx, uniform_offset: boff as u32, is_bloom: true });
                slot += 1;
            }
        }

        if slot > 0 {
            let used_bytes = slot * self.uniform_stride as usize;
            self.queue.write_buffer(&self.uniform_buf, 0, &self.uniform_staging[..used_bytes]);
        }

        // Upload VFX buffers
        let has_vfx = !vfx.is_empty();
        if has_vfx {
            let vuni = VfxUniforms { view_proj: vp_wgsl };
            self.queue.write_buffer(&self.vfx_uniform_buf, 0, bytemuck::bytes_of(&vuni));
            vfx.fill_instances(false, &mut self.vfx_alpha_scratch);
            vfx.fill_instances(true, &mut self.vfx_add_scratch);
            if !self.vfx_alpha_scratch.is_empty() {
                self.queue.write_buffer(&self.vfx_inst_alpha_vbo, 0, bytemuck::cast_slice(&self.vfx_alpha_scratch));
            }
            if !self.vfx_add_scratch.is_empty() {
                self.queue.write_buffer(&self.vfx_inst_add_vbo, 0, bytemuck::cast_slice(&self.vfx_add_scratch));
            }
        }

        let clear_color = match self.backdrop.as_str() {
            "studio" => wgpu::Color { r: 0.055 * 0.96, g: 0.082 * 0.96, b: 0.135 * 0.96, a: 0.96 },
            "checker" => wgpu::Color { r: 0.11 * 0.95, g: 0.13 * 0.95, b: 0.16 * 0.95, a: 0.95 },
            _ => wgpu::Color::TRANSPARENT,
        };

        let mut encoder = self.device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("frame_encoder"),
        });

        {
            let mut rpass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("character_and_vfx_pass"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &view,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(clear_color),
                        store: wgpu::StoreOp::Store,
                    },
                    depth_slice: None,
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });

            for cmd in &cmds {
                let layer = &self.layers[cmd.layer_idx];
                let mask_layer = &self.layers[cmd.mask_idx];
                rpass.set_pipeline(if cmd.is_bloom { &self.bloom_pipeline } else { &self.layer_pipeline });
                rpass.set_bind_group(0, &self.uniform_bg, &[cmd.uniform_offset]);
                rpass.set_bind_group(1, &layer.tex_bind_group, &[]);
                rpass.set_bind_group(2, &mask_layer.tex_bind_group, &[]);
                rpass.set_vertex_buffer(0, layer.vbo.slice(..));
                rpass.set_index_buffer(layer.ibo.slice(..), wgpu::IndexFormat::Uint16);
                rpass.draw_indexed(0..layer.index_count, 0, 0..1);
            }

            if has_vfx {
                if !self.vfx_alpha_scratch.is_empty() {
                    rpass.set_pipeline(&self.vfx_alpha_pipeline);
                    rpass.set_bind_group(0, &self.vfx_uniform_bg, &[]);
                    rpass.set_vertex_buffer(0, self.vfx_quad_vbo.slice(..));
                    rpass.set_vertex_buffer(1, self.vfx_inst_alpha_vbo.slice(..));
                    rpass.draw(0..6, 0..self.vfx_alpha_scratch.len() as u32);
                }
                if !self.vfx_add_scratch.is_empty() {
                    rpass.set_pipeline(&self.vfx_add_pipeline);
                    rpass.set_bind_group(0, &self.vfx_uniform_bg, &[]);
                    rpass.set_vertex_buffer(0, self.vfx_quad_vbo.slice(..));
                    rpass.set_vertex_buffer(1, self.vfx_inst_add_vbo.slice(..));
                    rpass.draw(0..6, 0..self.vfx_add_scratch.len() as u32);
                }
            }
        }

        // Composite egui speech bubbles + collapsible HUD on top of the exact same swapchain view
        draw_egui(&self.device, &self.queue, &mut encoder, &view);

        self.queue.submit(Some(encoder.finish()));
        self.queue.present(output);
        false
    }
}
