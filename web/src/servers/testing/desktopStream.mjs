// Inject a synthetic WebCodecs VideoDecoder that renders an ordinary synthetic desktop canvas frame
// (no real host, no credentials) plus a same-origin WebSocket mock implementing the BearDesk ticket handshake.
export function makeSyntheticEnvScript({ mode = 'ok', control = true, viewport = false, frameWidth = 1920, frameHeight = 1080, monitorWidth = 1920, monitorHeight = 1080, platform = 'windows', name = '设计工作站', errorMsg = '目标机器未开启原生桌面', errorCode = 'not_ready' }) {
  return `
  (() => {
    const enc = new TextEncoder();
    const dec = new TextDecoder();
    const ticket = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123456789_';
    const nonce = 'synthetic-review-nonce';

    async function makePeerCrypto(dir) {
      const key = await crypto.subtle.importKey('raw', enc.encode(ticket), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      const bits = await crypto.subtle.sign('HMAC', key, enc.encode('BearDesk/1/' + dir + '/' + nonce));
      const encrypt = dir === 'out';
      const aes = await crypto.subtle.importKey('raw', bits, 'AES-GCM', false, [encrypt ? 'encrypt' : 'decrypt']);
      let seq = 0n;
      return async data => {
        const iv = new Uint8Array(12);
        new DataView(iv.buffer).setBigUint64(4, ++seq);
        if (!encrypt) return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, aes, data.subarray(12)));
        const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aes, data);
        const out = new Uint8Array(12 + ct.byteLength);
        out.set(iv); out.set(new Uint8Array(ct), 12);
        return out;
      };
    }

    function paintSyntheticDesktop(w, h, tick) {
      const cv = document.createElement('canvas');
      cv.width = w; cv.height = h;
      const g = cv.getContext('2d');
      const grad = g.createLinearGradient(0, 0, w, h);
      grad.addColorStop(0, '#163547');
      grad.addColorStop(0.55, '#27596f');
      grad.addColorStop(1, '#3b7f82');
      g.fillStyle = grad;
      g.fillRect(0, 0, w, h);

      // Top status bar
      g.fillStyle = 'rgba(245, 249, 250, 0.92)';
      g.fillRect(0, 0, w, 44);
      g.fillStyle = '#182b33';
      g.font = '600 20px sans-serif';
      g.fillText(${JSON.stringify(name)} + ' · 合成普通桌面', 28, 29);
      g.fillStyle = '#117f70';
      g.fillText('已授权 · 帧 #' + tick, w - 210, 29);

      // Synthetic document card
      g.fillStyle = '#fffdf8';
      g.beginPath();
      g.roundRect(140, 120, 860, 560, 18);
      g.fill();
      g.fillStyle = '#ece9e1';
      g.fillRect(140, 120, 860, 56);
      g.fillStyle = '#ef7b6c'; g.beginPath(); g.arc(178, 148, 9, 0, Math.PI * 2); g.fill();
      g.fillStyle = '#f0ba47'; g.beginPath(); g.arc(208, 148, 9, 0, Math.PI * 2); g.fill();
      g.fillStyle = '#62ba78'; g.beginPath(); g.arc(238, 148, 9, 0, Math.PI * 2); g.fill();
      g.fillStyle = '#243033';
      g.font = '600 36px sans-serif';
      g.fillText('BearDesk 独立页合成桌面', 190, 246);
      g.fillStyle = '#5c6b6a';
      g.font = '24px sans-serif';
      g.fillText('仅用于离线浏览器交互与视觉验收，不连接真机', 190, 296);

      // Animated motion indicator bar
      const barX = 190 + ((tick * 36) % 520);
      g.fillStyle = '#e5f2ee';
      g.fillRect(190, 345, 720, 54);
      g.fillStyle = '#117f70';
      g.fillRect(barX, 345, 200, 54);
      g.fillStyle = '#ffffff';
      g.font = '600 22px monospace';
      g.fillText('60Hz SYNC', barX + 36, 380);

      // Right info panel
      g.fillStyle = 'rgba(255,255,255,0.14)';
      g.beginPath();
      g.roundRect(1080, 120, 680, 560, 18);
      g.fill();
      g.fillStyle = '#edf7f5';
      g.font = '600 28px sans-serif';
      g.fillText('双向快捷键与文件面板已就绪', 1126, 194);
      g.font = '22px sans-serif';
      g.fillStyle = 'rgba(237,247,245,0.86)';
      g.fillText('• 默认按授权直接进入控制', 1126, 256);
      g.fillText('• 支持文件上传 / 拖拽上传 / 下载', 1126, 304);
      g.fillText('• Win / Mac 复制粘贴撤销重做自动映射', 1126, 352);
      g.fillText('• 竖屏可一键铺满高度', 1126, 400);

      // Dock bar
      g.fillStyle = 'rgba(255,255,255,0.22)';
      g.beginPath();
      g.roundRect(620, h - 110, 680, 82, 24);
      g.fill();
      const colors = ['#55b7f5', '#2ec97f', '#f4b942', '#eb6a5a', '#7c8ef5', '#344756'];
      colors.forEach((c, i) => {
        g.fillStyle = c;
        g.beginPath();
        g.roundRect(664 + i * 102, h - 94, 54, 54, 14);
        g.fill();
      });
      return cv;
    }

    let frameTick = 0;
    window.EncodedVideoChunk = class SyntheticChunk {
      constructor(init) { Object.assign(this, init); }
    };
    window.VideoDecoder = class SyntheticDecoder {
      static async isConfigSupported() { return { supported: true }; }
      constructor({ output }) {
        this._output = output;
        this.state = 'unconfigured';
        this.decodeQueueSize = 0;
      }
      configure() { this.state = 'configured'; }
      decode(chunk) {
        const tick = ++frameTick;
        queueMicrotask(() => {
          if (this.state === 'closed') return;
          const img = paintSyntheticDesktop(${frameWidth}, ${frameHeight}, tick);
          this._output(new VideoFrame(img, { timestamp: chunk.timestamp }));
        });
      }
      close() { this.state = 'closed'; }
    };

    const RealWS = window.WebSocket;
    window.__bdSentHost = [];
    window.WebSocket = class MockNativeWS {
      constructor(url) {
        if (!String(url).includes('/desktop/native')) return new RealWS(url);
        this.url = url;
        this.readyState = 1;
        this.binaryType = '';
        this._closed = false;
        this._listeners = new Map();
        queueMicrotask(() => this.onopen?.());
      }
      addEventListener(t, fn) {
        const list = this._listeners.get(t) || [];
        list.push(fn); this._listeners.set(t, list);
      }
      close() {
        if (this._closed) return;
        this._closed = true;
        this.readyState = 3;
        clearInterval(this._timer);
      }
      async send(data) {
        if (typeof data === 'string') {
          const msg = JSON.parse(data);
          if (msg.t === 'open') {
            if (${JSON.stringify(mode)} === 'error') {
              queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ t: 'error', message: ${JSON.stringify(errorMsg)}, code: ${JSON.stringify(errorCode)} }) }));
              return;
            }
            this._seal = await makePeerCrypto('out');
            this._open = await makePeerCrypto('in');
            this.onmessage?.({ data: JSON.stringify({ t: 'hello', ticket, nonce, rtc: false }) });
          }
          return;
        }
        if (!this._open || this._closed) return;
        const plain = dec.decode(await this._open(new Uint8Array(data)));
        if (plain === 'start') {
          const sendJson = async obj => {
            if (this._closed) return;
            const raw = enc.encode(JSON.stringify(obj));
            const pkt = new Uint8Array(1 + raw.length);
            pkt[0] = 3; pkt.set(raw, 1);
            this.onmessage?.({ data: (await this._seal(pkt)).buffer });
          };
          const sendFrame = async () => {
            if (this._closed) return;
            const idr = new Uint8Array([0,0,0,1,0x67,0x42,0xe0,0x1f,0,0,0,1,0x68,0xce,0x38,0x80,0,0,0,1,0x65,0x88]);
            const pkt = new Uint8Array(1 + idr.length);
            pkt[0] = 1; pkt.set(idr, 1);
            this.onmessage?.({ data: (await this._seal(pkt)).buffer });
          };
          await sendJson({ t: 'policy', name: ${JSON.stringify(name)}, platform: ${JSON.stringify(platform)}, control: ${Boolean(control)} });
          await sendJson({
            t: 'display',
            monitors: [{ name: '主显示器', width: ${monitorWidth}, height: ${monitorHeight} }, { name: '扩展屏', width: 2560, height: 1440 }],
            monitor: 0, width: ${frameWidth}, height: ${frameHeight}, viewport: ${Boolean(viewport)}, encoder: 'Synthetic-H264', audio: true, control: ${Boolean(control)},
          });
          await sendJson({ t: 'stats', rtt: 4, kbps: 4200, fps: 30, targetKbps: 4500, targetFps: 30, dropped: 0 });
          await sendFrame();
          this._timer = setInterval(() => { void sendFrame(); }, 120);
        } else {
          try { window.__bdSentHost.push(JSON.parse(plain)); } catch {}
        }
      }
    };
  })();
  `;
}
