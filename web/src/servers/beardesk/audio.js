// IMA ADPCM unpacker for 48 kHz stereo S16LE audio packets (kinds 4 and 5).
const sizes = [
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45,
  50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230,
  253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963,
  1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327,
  3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442,
  11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767,
];
const increments = [-1, -1, -1, -1, 2, 4, 6, 8];

export function unpackAudio(p) {
  if (p[0] === 5 && p.length === 3) {
    const frames = (p[1] << 8) | p[2];
    if (frames > 0 && frames <= 4800) return new Uint8Array(frames * 4);
  }
  if (p[0] !== 4 || p.length < 7 || p.length > 4806 || p[5] > 88 || p[6] > 88) {
    throw new Error('音频格式错误');
  }
  const pcm = new Uint8Array((p.length - 6) * 4);
  const out = new DataView(pcm.buffer);
  pcm.set(p.subarray(1, 5));
  for (let c = 0; c < 2; c++) {
    let sample = out.getInt16(c * 2, true);
    let index = p[5 + c];
    for (let i = 7; i < p.length; i++) {
      const code = (p[i] >> (c * 4)) & 15;
      const step = sizes[index];
      let delta = step >> 3;
      if (code & 4) delta += step;
      if (code & 2) delta += step >> 1;
      if (code & 1) delta += step >> 2;
      sample = Math.max(-32768, Math.min(32767, sample + (code & 8 ? -delta : delta)));
      index = Math.max(0, Math.min(88, index + increments[code & 7]));
      out.setInt16(4 * (i - 6) + c * 2, sample, true);
    }
  }
  return pcm;
}
