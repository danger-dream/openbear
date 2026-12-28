// WebCodecs H.264 decoder, zero-copy WebGL2 presenter (with 2D Canvas and MediaStreamTrackGenerator fallback),
// refresh-cycle deduplicated presentation FPS counter, and WebAudio PCM player.

const hex = n => n.toString(16).padStart(2, '0');
const timingUUID = new Uint8Array([
  0x42, 0x65, 0x61, 0x72, 0x44, 0x65, 0x73, 0x6b,
  0x54, 0x69, 0x6d, 0x69, 0x6e, 0x67, 0x30, 0x31,
]); // "BearDeskTiming01"
const textDec = new TextDecoder();

function unescapeRBSP(src) {
  const out = new Uint8Array(src.length);
  let j = 0;
  for (let i = 0; i < src.length; i++) {
    if (i >= 2 && src[i] === 0x03 && src[i - 1] === 0 && src[i - 2] === 0) continue;
    out[j++] = src[i];
  }
  return out.subarray(0, j);
}

export function extractTiming(au) {
  for (let i = 0; i + 4 < au.length; i++) {
    if (au[i] || au[i + 1]) continue;
    let start = 0;
    if (au[i + 2] === 1) start = i + 3;
    else if (au[i + 2] === 0 && au[i + 3] === 1) start = i + 4;
    else continue;
    if (start >= au.length) break;
    let end = au.length;
    for (let j = start; j + 2 < au.length; j++) {
      if (!au[j] && !au[j + 1] && (au[j + 2] === 1 || (!au[j + 2] && au[j + 3] === 1))) {
        end = j;
        break;
      }
    }
    if ((au[start] & 31) === 6) {
      const rbsp = unescapeRBSP(au.subarray(start + 1, end));
      let p = 0;
      while (p < rbsp.length) {
        let ptype = 0;
        while (p < rbsp.length && rbsp[p] === 0xff) { ptype += 255; p++; }
        if (p >= rbsp.length) break;
        ptype += rbsp[p++];
        let psize = 0;
        while (p < rbsp.length && rbsp[p] === 0xff) { psize += 255; p++; }
        if (p >= rbsp.length) break;
        psize += rbsp[p++];
        if (p + psize > rbsp.length) break;
        if (ptype === 5 && psize > 16) {
          let match = true;
          for (let k = 0; k < 16; k++) {
            if (rbsp[p + k] !== timingUUID[k]) { match = false; break; }
          }
          if (match) {
            try { return JSON.parse(textDec.decode(rbsp.subarray(p + 16, p + psize))); } catch {}
          }
        }
        p += psize;
      }
    }
    i = end - 1;
  }
  return null;
}

export function inspectAccessUnit(au) {
  let sps, pps, idr = false, slice = false;
  for (let i = 0; i + 3 < au.length; i++) {
    if (au[i] || au[i + 1]) continue;
    let start = 0;
    if (au[i + 2] === 1) start = i + 3;
    else if (au[i + 2] === 0 && au[i + 3] === 1) start = i + 4;
    else continue;
    const type = au[start] & 31;
    if (type === 7 && start + 3 < au.length) sps = `avc1.${hex(au[start + 1])}${hex(au[start + 2])}${hex(au[start + 3])}`;
    else if (type === 8) pps = true;
    else if (type === 5) idr = true;
    else if (type === 1) slice = true;
    i = start;
  }
  return idr && sps && pps ? sps : slice ? 'delta' : null;
}

function glSurface(canvas, present, fallback) {
  const glCanvas = document.createElement('canvas');
  glCanvas.setAttribute('aria-hidden', 'true');
  glCanvas.className = 'bd-live-picture bd-live-gl';
  const gl = glCanvas.getContext('webgl2', {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    desynchronized: true,
    preserveDrawingBuffer: true,
    powerPreference: 'high-performance',
  });
  if (!gl) return null;
  try {
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const renderer = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || '') : String(gl.getParameter(gl.RENDERER) || '');
    if (!renderer || /swiftshader|llvmpipe|software/i.test(renderer)) {
      gl.getExtension('WEBGL_lose_context')?.loseContext();
      return null;
    }
  } catch {
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return null;
  }

  const vsSrc = '#version 300 es\nconst vec2 p[3]=vec2[3](vec2(-1.,-1.),vec2(3.,-1.),vec2(-1.,3.));out vec2 uv;void main(){gl_Position=vec4(p[gl_VertexID],0.,1.);uv=vec2((p[gl_VertexID].x+1.)*.5,1.-(p[gl_VertexID].y+1.)*.5);}';
  const fsSrc = '#version 300 es\nprecision mediump float;uniform sampler2D tex;in vec2 uv;out vec4 c;void main(){c=texture(tex,uv);}';
  const compile = (type, src) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) { gl.deleteShader(s); return null; }
    return s;
  };
  const vs = compile(gl.VERTEX_SHADER, vsSrc);
  const fs = compile(gl.FRAGMENT_SHADER, fsSrc);
  if (!vs || !fs) {
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return null;
  }
  const prog = gl.createProgram();
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    gl.deleteProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return null;
  }
  gl.useProgram(prog);
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

  canvas.after(glCanvas);
  let pending = null, raf = 0, skipped = 0, ended = false;

  function close() {
    if (ended) return;
    ended = true;
    glCanvas.removeEventListener('webglcontextlost', lost);
    cancelAnimationFrame(raf);
    pending?.close();
    pending = null;
    glCanvas.remove();
    if (!gl.isContextLost()) {
      gl.deleteTexture(tex);
      gl.deleteProgram(prog);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
  }
  function fail(frame) {
    if (ended) return;
    pending = null;
    close();
    fallback(frame, skipped, true);
  }
  function lost(event) {
    event.preventDefault();
    fail(pending);
  }
  glCanvas.addEventListener('webglcontextlost', lost);

  function paint() {
    raf = 0;
    if (ended || !pending) return;
    const frame = pending;
    pending = null;
    try {
      const w = frame.displayWidth;
      const h = frame.displayHeight;
      if (glCanvas.width !== w || glCanvas.height !== h) {
        glCanvas.width = w;
        glCanvas.height = h;
        gl.viewport(0, 0, w, h);
      }
      const t0 = performance.now();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      if (gl.isContextLost()) return fail(frame);
      present(w, h, 1, frame.timestamp, (performance.now() - t0) * 1000, 'webgl');
    } catch {
      return fail(frame);
    }
    frame.close();
  }

  return {
    isGL: true,
    push(frame, immediate) {
      if (ended) { frame.close(); return; }
      if (pending) { pending.close(); skipped++; }
      pending = frame;
      if (raf) return;
      if (immediate) paint();
      else raf = requestAnimationFrame(paint);
    },
    get skipped() { return skipped; },
    close,
  };
}

function videoSurface(canvas, present, fallback) {
  if (!globalThis.MediaStreamTrackGenerator) return null;
  const video = document.createElement('video');
  if (!video.requestVideoFrameCallback) return null;
  video.muted = true;
  video.playsInline = true;
  video.autoplay = true;
  video.setAttribute('aria-hidden', 'true');
  video.className = 'bd-live-picture';
  let track, writer, callback, deadline, latest, ended = false, writing = true;
  const queued = [];
  let skipped = 0;
  let last = -1;

  function close() {
    ended = true;
    clearTimeout(deadline);
    if (callback) video.cancelVideoFrameCallback(callback);
    video.onpause = video.onerror = null;
    video.srcObject = null;
    video.remove();
    latest?.close();
    latest = null;
    writer?.abort().catch(() => {});
    track?.stop();
  }
  function fail() {
    if (ended) return;
    const frame = latest;
    latest = null;
    close();
    fallback(frame, skipped + Math.max(0, queued.length - 1), queued.length > 0);
  }
  function submit() {
    if (ended || !latest || writing || latest.timestamp === last) return;
    last = latest.timestamp;
    writing = true;
    const copy = latest.clone();
    writer.write(copy).then(() => {
      writing = false;
      submit();
    }, () => { copy.close(); fail(); });
  }
  function displayed(_, meta) {
    if (ended) return;
    clearTimeout(deadline);
    deadline = null;
    const ts = Math.round(meta.mediaTime * 1e6);
    let delivered = 0;
    while (queued.length && queued[0] <= ts) {
      queued.shift();
      delivered++;
    }
    skipped += Math.max(0, delivered - 1);
    if (queued.length) deadline = setTimeout(fail, 500);
    present(video.videoWidth, video.videoHeight, 1, ts, 0, 'video');
    if (!ended) callback = video.requestVideoFrameCallback(displayed);
  }
  try {
    track = new MediaStreamTrackGenerator({ kind: 'video' });
    writer = track.writable.getWriter();
    writer.closed.catch(fail);
    video.srcObject = new MediaStream([track]);
    canvas.after(video);
    video.onpause = video.onerror = fail;
    callback = video.requestVideoFrameCallback(displayed);
    video.play().catch(fail);
    setTimeout(() => { writing = false; submit(); }, 0);
  } catch {
    close();
    return null;
  }
  return {
    isGL: false,
    push(frame) {
      latest?.close();
      latest = frame;
      queued.push(frame.timestamp);
      if (queued.length > 64) return fail();
      deadline ??= setTimeout(fail, 500);
      submit();
    },
    get skipped() { return skipped; },
    close,
  };
}

/**
 * Refresh-cycle deduplicated presentation FPS tracker.
 * Multiple paints inside a single display refresh (rAF tick) count as at most 1 presented frame.
 */
export function createFrameCadence({ raf = globalThis.requestAnimationFrame, cancelRaf = globalThis.cancelAnimationFrame } = {}) {
  let epoch = 0;
  let lastEpoch = -1;
  let presented = 0;
  let rawPaints = 0;
  let overwritten = 0;
  let handle = 0;
  let running = false;

  function tick() {
    handle = 0;
    if (!running) return;
    epoch++;
    handle = raf(tick);
  }

  function start() {
    if (running || typeof raf !== 'function') return;
    running = true;
    epoch++;
    handle = raf(tick);
  }

  function stop() {
    running = false;
    if (handle && typeof cancelRaf === 'function') cancelRaf(handle);
    handle = 0;
  }

  function markPresented(count = 1) {
    if (count <= 0) return;
    rawPaints += count;
    if (!running) start();
    if (epoch !== lastEpoch) {
      lastEpoch = epoch;
      presented++;
      if (count > 1) overwritten += count - 1;
    } else {
      overwritten += count;
    }
  }

  function sample(seconds) {
    const dt = Math.max(seconds || 1, 0.05);
    const fps = Math.round(presented / dt);
    const rawFps = Math.round(rawPaints / dt);
    const dup = overwritten;
    presented = 0;
    rawPaints = 0;
    overwritten = 0;
    return { fps, rawFps, overwritten: dup };
  }

  function reset() {
    stop();
    epoch = 0;
    lastEpoch = -1;
    presented = 0;
    rawPaints = 0;
    overwritten = 0;
  }

  return { start, stop, markPresented, sample, reset };
}

export function videoPlayer(canvas, requestKey, onSize, warn, highRate = () => false) {
  const context = canvas.getContext('2d', { alpha: false, desynchronized: true });
  const cadence = createFrameCadence();
  let decoder, codec, pending, raf = 0, deadline, failed = 0, software = false;
  let starting = false;
  let lastRequest = -Infinity, timestamp = 0, received = 0, dropped = 0;
  const inflight = new Set();
  const timingByTs = new Map();
  const timingById = new Map();
  const timingHistory = [];
  if (typeof window !== 'undefined') window.__beardeskTiming = timingHistory;
  let lastPaint = -Infinity, surface = null, useCanvas = false, triedGL = false, slowPaints = 0;

  function recordTiming(ts, renderUs, mode) {
    const info = timingByTs.get(ts);
    if (!info) return;
    timingByTs.delete(ts);
    const entry = {
      id: info.id,
      capUs: info.cap ?? 0,
      convUs: info.conv ?? 0,
      encUs: info.enc ?? 0,
      txUs: info.tx ?? 0,
      decodeUs: Math.round(performance.now() * 1000 - info.pushedAtUs),
      renderUs: Math.round(renderUs),
      mode,
    };
    timingById.set(entry.id, entry);
    timingHistory.push(entry);
    if (timingHistory.length > 120) {
      const droppedEntry = timingHistory.shift();
      timingById.delete(droppedEntry.id);
    }
  }

  function detach() {
    if (!surface) return;
    dropped += surface.skipped;
    surface.close();
    surface = null;
  }

  function present(w, h, count, ts = -1, renderUs = 0, mode = 'canvas') {
    cadence.markPresented(count);
    failed = 0;
    if (ts >= 0) recordTiming(ts, renderUs, mode);
    onSize(w, h);
  }

  function fallback(frame, skipped, fresh) {
    surface = null;
    useCanvas = true;
    dropped += skipped;
    if (!frame) {
      lastRequest = -Infinity;
      return keyframe();
    }
    pending = frame;
    render(fresh ? 1 : 0);
  }

  function fastPath(frame) {
    if (useCanvas) return false;
    if (!surface && !triedGL) {
      triedGL = true;
      try { surface = glSurface(canvas, present, fallback); } catch { useCanvas = true; }
    }
    if (surface?.isGL) {
      const w = frame.displayWidth;
      const h = frame.displayHeight;
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      // Only present() may report a new picture: a queued frame may still be
      // superseded or cancelled. An isolated frame need not wait a refresh.
      surface.push(frame, !inflight.size && !highRate());
      return true;
    }
    if (!highRate() || slowPaints < 6) return false;
    if (!surface) {
      surface = videoSurface(canvas, present, fallback);
      if (!surface) { useCanvas = true; return false; }
      if (pending) {
        cancelAnimationFrame(raf);
        raf = 0;
        clearTimeout(deadline);
        pending.close();
        pending = null;
        dropped++;
      }
    }
    const w = frame.displayWidth;
    const h = frame.displayHeight;
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    surface.push(frame);
    return true;
  }

  function keyframe() {
    if (performance.now() - lastRequest < 850 || document.hidden) return;
    lastRequest = performance.now();
    requestKey();
  }

  function reset() {
    if (document.hidden) cadence.reset();
    if (surface?.isGL) triedGL = false;
    detach();
    const old = decoder;
    decoder = null;
    starting = false;
    if (old && old.state !== 'closed') {
      try { old.close(); } catch {}
    }
    cancelAnimationFrame(raf);
    raf = 0;
    clearTimeout(deadline);
    pending?.close();
    dropped += inflight.size + Number(Boolean(pending));
    pending = null;
    inflight.clear();
    timingByTs.clear();
    timingById.clear();
    lastPaint = -Infinity;
  }

  function recover() {
    reset();
    if (++failed === 2 && !software) {
      software = true;
      warn('视频解码未能启动，正在尝试软件解码。');
    } else if (failed === 3) {
      warn('H.264 解码异常，请降低画质或切换支持 H.264 的浏览器。');
    }
    keyframe();
  }

  function render(count = 1) {
    if (!pending) return;
    cancelAnimationFrame(raf);
    raf = 0;
    clearTimeout(deadline);
    const now = performance.now();
    if (inflight.size >= 3 && now - pending.timestamp / 1000 > 80 && now - lastPaint < 24) {
      deadline = setTimeout(() => render(), Math.ceil(24 - (now - lastPaint)));
      return;
    }
    const frame = pending;
    pending = null;
    try {
      const w = frame.displayWidth;
      const h = frame.displayHeight;
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      const start = performance.now();
      context.drawImage(frame, 0, 0, w, h);
      lastPaint = performance.now();
      if (highRate()) {
        slowPaints = lastPaint - start >= 11.5 ? Math.min(6, slowPaints + 1) : Math.max(0, slowPaints - 1);
      }
      present(w, h, count, frame.timestamp, (lastPaint - start) * 1000, 'canvas');
    } catch {
      recover();
    } finally {
      frame.close();
    }
  }

  function configure(name) {
    reset();
    codec = name;
    const current = new VideoDecoder({
      output(frame) {
        if (current !== decoder) { frame.close(); return; }
        starting = false;
        inflight.delete(frame.timestamp);
        if (fastPath(frame)) return;
        if (pending) {
          pending.close();
          dropped++;
          pending = frame;
          if (!highRate() && !inflight.size && performance.now() - lastPaint >= 8) render();
          return;
        }
        pending = frame;
        const elapsed = performance.now() - lastPaint;
        if ((!highRate() && !inflight.size && elapsed >= 8) || (highRate() && !inflight.size && elapsed >= 18)) {
          render();
          return;
        }
        if (!raf) {
          raf = requestAnimationFrame(() => { raf = 0; render(); });
          deadline = setTimeout(() => { raf = 0; render(); }, highRate() ? 25 : Math.max(2, 9 - elapsed));
        }
      },
      error() { if (current === decoder) recover(); },
    });
    decoder = current;
    starting = true;
    current.configure({
      codec,
      optimizeForLatency: true,
      hardwareAcceleration: software ? 'prefer-software' : 'no-preference',
    });
  }

  function push(data) {
    received++;
    if (document.hidden) return;
    const type = inspectAccessUnit(data);
    const now = performance.now() * 1000;
    const oldest = inflight.values().next().value;
    // Initializing the decoder can take longer than the playback latency budget.
    // Keep the reference chain intact until the first output, but bound a hung start.
    if (starting) {
      if (inflight.size >= 64 || now - oldest > 1000000) recover();
    } else if (inflight.size >= 16 || now - oldest > 180000 || (type && type !== 'delta' && inflight.size > 4 && now - oldest > 90000)) {
      reset();
    }
    if (!type || (!decoder && type === 'delta')) {
      dropped++;
      if (!type) reset();
      return keyframe();
    }
    try {
      if (type !== 'delta' && (!decoder || type !== codec)) configure(type);
      timestamp = Math.max(timestamp + 1, Math.floor(now));
      inflight.add(timestamp);
      const sei = extractTiming(data);
      if (sei && sei.id) {
        timingByTs.set(timestamp, { ...sei, pushedAtUs: now });
        if (timingByTs.size > 64) timingByTs.delete(timingByTs.keys().next().value);
      }
      decoder.decode(new EncodedVideoChunk({ type: type === 'delta' ? 'delta' : 'key', timestamp, data }));
    } catch {
      recover();
    }
  }

  return {
    push,
    reset,
    acceptTxTiming(msg) {
      if (!msg?.id) return;
      const entry = timingById.get(msg.id);
      if (entry) entry.txUs = msg.txUs ?? 0;
    },
    refresh() {
      reset();
      triedGL = useCanvas = false;
      lastRequest = -Infinity;
      keyframe();
    },
    clear() {
      reset();
      cadence.reset();
      received = dropped = failed = slowPaints = 0;
      triedGL = useCanvas = software = false;
      lastRequest = -Infinity;
      timingHistory.length = 0;
      canvas.width = canvas.height = 1;
    },
    sample(seconds) {
      const dt = Math.max(seconds || 1, 0.05);
      const queue = Math.max(decoder?.decodeQueueSize || 0, inflight.size);
      const receivedFps = Math.round(received / dt);
      const { fps, rawFps, overwritten } = cadence.sample(dt);
      received = 0;
      if (queue && performance.now() * 1000 - inflight.values().next().value > 1000000) {
        if (starting) recover();
        else reset();
      }
      if (!decoder) keyframe();
      return {
        queue,
        receivedFps,
        fps,
        rawFps,
        dropped: dropped + overwritten + (surface?.skipped || 0),
      };
    },
    timingHistory() {
      return timingHistory.slice();
    },
    destroy() {
      this.clear();
    },
  };
}

export function soundPlayer() {
  let context = null;
  let next = 0;
  const scheduled = new Set();

  function flush() {
    for (const source of scheduled) {
      try { source.stop(); } catch {}
    }
    scheduled.clear();
    next = 0;
  }
  function close() {
    flush();
    context?.close().catch(() => {});
    context = null;
  }
  async function start() {
    const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!AudioCtx) return false;
    context ??= new AudioCtx({ latencyHint: 'interactive' });
    const local = context;
    await local.resume();
    return local === context && local.state === 'running';
  }
  function push(data) {
    if (context?.state !== 'running' || document.hidden || !data.length || data.length % 4) return;
    const frames = data.length / 4;
    if (frames > 4800) return;
    const pcm = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const buffer = context.createBuffer(2, frames, 48000);
    const left = buffer.getChannelData(0);
    const right = buffer.getChannelData(1);
    for (let i = 0; i < frames; i++) {
      left[i] = pcm.getInt16(4 * i, true) / 32768;
      right[i] = pcm.getInt16(4 * i + 2, true) / 32768;
    }
    const now = context.currentTime;
    if (next - now > 0.16) flush();
    if (next <= now) next = now + 0.032;
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    scheduled.add(source);
    source.onended = () => scheduled.delete(source);
    source.start(next);
    next += buffer.duration;
  }
  return { start, push, flush, close, active: () => context?.state === 'running' };
}
