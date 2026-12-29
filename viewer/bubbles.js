/**
 * bubbles.js — Stacked floating speech & status bubble controller.
 * Zero-import leaf module with explicit callback boundaries.
 */

const MAX_STACK_BUBBLES = 3;

export class BubbleController {
  constructor(opts = {}) {
    this.stackEl = opts.bubbleStackEl || null;
    this.onInvalidateRects = typeof opts.onInvalidateRects === "function" ? opts.onInvalidateRects : () => {};
    this.onSpeechChar = typeof opts.onSpeechChar === "function" ? opts.onSpeechChar : () => {};
    this.onBumpActivity = typeof opts.onBumpActivity === "function" ? opts.onBumpActivity : () => {};
    this.isVisible = typeof opts.isVisible === "function" ? opts.isVisible : () => !document.hidden;

    this.activeBubbles = [];
    this.pendingSeqTimers = [];
    this.lastReplyBatchSig = "";
    this.lastReplyBatchTime = 0;
    this.recentSentHeads = new Map();
  }

  isCompactViewport() {
    return window.innerWidth <= 520 || window.innerHeight <= 560;
  }

  getMaxStackBubbles() {
    return this.isCompactViewport() ? 1 : MAX_STACK_BUBBLES;
  }

  get count() {
    return this.activeBubbles.length;
  }

  clampToViewport() {
    if (this.isCompactViewport()) {
      while (this.activeBubbles.length > 1) {
        this.removeEntry(this.activeBubbles[0], true);
      }
    }
  }

  getActiveRects() {
    const rects = [];
    for (let i = 0; i < this.activeBubbles.length; i++) {
      const entry = this.activeBubbles[i];
      if (!entry.removed) {
        rects.push(entry.el.getBoundingClientRect());
      }
    }
    return rects;
  }

  cancelPendingSequence() {
    for (const t of this.pendingSeqTimers) clearTimeout(t);
    this.pendingSeqTimers = [];
  }

  removeEntry(entry, immediate = false) {
    if (!entry || entry.removed) return;
    entry.removed = true;
    if (entry.hideTimer) clearTimeout(entry.hideTimer);
    if (entry.typeTimer) clearInterval(entry.typeTimer);
    if (entry.rmTimer) clearTimeout(entry.rmTimer);
    entry.el.classList.remove("visible");
    const idx = this.activeBubbles.indexOf(entry);
    if (idx >= 0) this.activeBubbles.splice(idx, 1);
    this.onInvalidateRects();
    if (immediate) {
      if (entry.el.parentNode) entry.el.parentNode.removeChild(entry.el);
    } else {
      entry.rmTimer = setTimeout(() => {
        if (entry.el.parentNode) entry.el.parentNode.removeChild(entry.el);
        this.onInvalidateRects();
      }, 210);
    }
  }

  purgeDyingStatusNodes() {
    if (!this.stackEl) return;
    for (const node of Array.from(this.stackEl.querySelectorAll(".speech-bubble.status-style:not(.visible)"))) {
      if (node.parentNode) node.parentNode.removeChild(node);
    }
  }

  hideAll() {
    this.cancelPendingSequence();
    for (const entry of [...this.activeBubbles]) this.removeEntry(entry, false);
  }

  clearStatus(immediate = false) {
    for (const entry of [...this.activeBubbles]) {
      if (entry.isStatus || entry.isWaiting) this.removeEntry(entry, immediate);
    }
    if (immediate) this.purgeDyingStatusNodes();
  }

  push(text, opts = {}) {
    if (!this.stackEl) return;
    const clean = String(text || "").trim();
    if (!clean) return;
    this.onBumpActivity();

    const isStatus = !!opts.statusStyle;
    const isWaiting = !!opts.waitingStyle;
    const isUpdate = !!opts.updateStyle;
    const durationMs = opts.durationMs ?? (isUpdate ? 14000 : isStatus ? 3200 : isWaiting ? 8200 : 7400);

    if (isUpdate) {
      for (const prev of [...this.activeBubbles]) {
        if (!prev.removed && prev.isUpdate) this.removeEntry(prev, true);
      }
    } else if (isStatus) {
      const existing = this.activeBubbles.find((e) => !e.removed && e.isStatus);
      if (existing) {
        if (existing.el.textContent !== clean) {
          existing.el.textContent = clean;
          this.onInvalidateRects();
        }
        if (opts.accentColor && !isUpdate) {
          existing.el.style.setProperty("--bubble-accent", opts.accentColor);
          existing.el.classList.add("has-dot");
        } else {
          existing.el.classList.remove("has-dot");
        }
        if (existing.hideTimer) clearTimeout(existing.hideTimer);
        if (durationMs > 0) {
          existing.hideTimer = setTimeout(() => this.removeEntry(existing), durationMs);
        }
        return;
      }
      this.clearStatus(true);
    } else if (isWaiting) {
      const existing = this.activeBubbles.find((e) => !e.removed && e.isWaiting && e.fullText === clean);
      if (existing) {
        if (existing.hideTimer) clearTimeout(existing.hideTimer);
        if (durationMs > 0) {
          existing.hideTimer = setTimeout(() => this.removeEntry(existing), durationMs);
        }
        return;
      }
      this.clearStatus(true);
    } else {
      this.clearStatus(true);
      const maxBubbles = this.getMaxStackBubbles();
      while (this.activeBubbles.length >= maxBubbles) {
        this.removeEntry(this.activeBubbles[0], true);
      }
    }

    const el = document.createElement("div");
    el.className = "speech-bubble" + (isUpdate ? " update-style" : isStatus ? " status-style" : "");
    el.title = opts.title || "Click to dismiss";
    if (opts.accentColor && !isUpdate) {
      el.style.setProperty("--bubble-accent", opts.accentColor);
      el.classList.add("has-dot");
    } else {
      el.classList.remove("has-dot");
    }

    const entry = {
      el,
      fullText: clean,
      isStatus,
      isWaiting,
      isUpdate,
      hideTimer: null,
      typeTimer: null,
      rmTimer: null,
      removed: false,
    };

    if (isUpdate) {
      const txtSpan = document.createElement("span");
      txtSpan.textContent = clean;
      const linkSvg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      linkSvg.setAttribute("viewBox", "0 0 24 24");
      linkSvg.setAttribute("fill", "none");
      linkSvg.setAttribute("stroke", "currentColor");
      linkSvg.setAttribute("stroke-width", "2");
      linkSvg.setAttribute("stroke-linecap", "round");
      linkSvg.setAttribute("stroke-linejoin", "round");
      linkSvg.classList.add("update-link-icon");
      linkSvg.innerHTML =
        '<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path><polyline points="15 3 21 3 21 9"></polyline><line x1="10" y1="14" x2="21" y2="3"></line>';
      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "update-dismiss-btn";
      closeBtn.setAttribute("aria-label", "Dismiss");
      closeBtn.innerHTML =
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>';
      el.appendChild(txtSpan);
      el.appendChild(linkSvg);
      el.appendChild(closeBtn);
      closeBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this.removeEntry(entry);
      });
    } else {
      el.textContent = isStatus ? clean : "";
    }
    this.stackEl.appendChild(el);

    this.activeBubbles.push(entry);
    this.onInvalidateRects();
    el.addEventListener("click", () => {
      if (typeof opts.onClick === "function") opts.onClick();
      this.removeEntry(entry);
    });

    requestAnimationFrame(() => {
      if (!entry.removed) {
        el.classList.add("visible");
        this.onInvalidateRects();
      }
    });

    if (!isStatus && !isUpdate) {
      if (!this.isVisible()) {
        el.textContent = clean;
        this.onInvalidateRects();
      } else {
        let i = 0;
        const step = Math.max(1, Math.ceil(clean.length / 26));
        entry.typeTimer = setInterval(() => {
          if (!this.isVisible()) {
            el.textContent = clean;
            clearInterval(entry.typeTimer);
            entry.typeTimer = null;
            this.onInvalidateRects();
            return;
          }
          i = Math.min(clean.length, i + step);
          el.textContent = clean.slice(0, i);
          if (!isWaiting && i > 0) {
            this.onSpeechChar(clean[i - 1]);
          }
          if (i >= clean.length) {
            clearInterval(entry.typeTimer);
            entry.typeTimer = null;
            this.onInvalidateRects();
          }
        }, 22);
      }
    }

    if (durationMs > 0) {
      entry.hideTimer = setTimeout(() => this.removeEntry(entry), durationMs);
    }
  }

  show(text, opts = {}) {
    if (Array.isArray(text)) {
      this.showSequence(text, opts);
      return;
    }
    const clean = String(text || "").trim();
    if (!clean) {
      this.hideAll();
      return;
    }
    this.push(clean, opts);
  }

  showSequence(items, opts = {}) {
    const list = (Array.isArray(items) ? items : [items])
      .map((s) => String(s || "").trim())
      .filter(Boolean)
      .slice(0, MAX_STACK_BUBBLES);
    if (list.length === 0) return;

    const isStatus = !!opts.statusStyle;
    const normHead = (s) => s.replace(/\s+/g, "").slice(0, 22);
    let newItems = list;

    if (!isStatus) {
      const sig = list.join("\n");
      const now = performance.now();
      const recent = now - this.lastReplyBatchTime < 60000;
      if (sig === this.lastReplyBatchSig && recent) {
        return;
      }
      for (const [k, ts] of this.recentSentHeads) {
        if (now - ts > 90000) this.recentSentHeads.delete(k);
      }
      const filtered = list.filter((s) => {
        const h = normHead(s);
        return h.length < 8 || !this.recentSentHeads.has(h);
      });
      this.lastReplyBatchSig = sig;
      this.lastReplyBatchTime = now;
      if (filtered.length === 0) return;
      for (const s of filtered) {
        const h = normHead(s);
        if (h.length >= 8) this.recentSentHeads.set(h, now);
      }
      newItems = filtered;
    }

    if (newItems.length === list.length) {
      this.cancelPendingSequence();
    }
    this.clearStatus(true);

    if (isStatus) {
      this.push(list[0], opts);
      return;
    }

    const compact = this.isCompactViewport();
    const staggerMs = opts.staggerMs ?? (compact ? 2400 : 1200);
    const baseDur = opts.durationMs ?? (compact ? 5600 : 7000);
    newItems.forEach((sentence, idx) => {
      const delay = idx * staggerMs;
      const dur = compact ? baseDur : baseDur + (newItems.length - 1 - idx) * 900;
      if (delay === 0) {
        this.push(sentence, { ...opts, statusStyle: false, durationMs: dur });
      } else {
        const t = setTimeout(() => {
          this.push(sentence, { ...opts, statusStyle: false, durationMs: dur });
        }, delay);
        this.pendingSeqTimers.push(t);
      }
    });
  }
}
