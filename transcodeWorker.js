/**
 * Transcode Worker: loads libav.js (same build as Video DownloadHelper),
 * demuxes segments (TS/FLV) and muxes to MP4 via in-memory device.
 * Message protocol: { type: 'transcode', id, format, segments } -> { type: 'done', id, data } | { type: 'error', id, error }
 * Supports { type: 'abort', id } to cancel.
 */

(function () {
  const TAG = "[TranscodeWorker]";
  const OUTPUT_FILENAME = "out.mp4";
  let libavInstance = null;
  let abortId = null;

  function getLibavBase() {
    const base = chrome?.runtime?.getURL?.("libav/");
    if (!base) throw new Error("chrome.runtime.getURL not available");
    return base;
  }

  async function getLibav() {
    if (libavInstance) {
      console.log(TAG, "reusing existing libav instance");
      return libavInstance;
    }
    const base = getLibavBase();
    console.log(TAG, "loading libav from", base);
    self.LibAV = { base };
    const mjsUrl = base + "libav-6.8.8.0-remux-min.wasm.mjs";
    console.log(TAG, "importing libav mjs:", mjsUrl);
    const mod = await import(/* @vite-ignore */ mjsUrl);
    const LibAV = mod.default;
    console.log(TAG, "instantiating LibAV({ noworker: true })...");
    libavInstance = await LibAV({ noworker: true });
    console.log(TAG, "libav ready");
    return libavInstance;
  }

  /** In-memory device: open() clears; onwrite(name, pos, data) accumulates; close() returns ArrayBuffer */
  class MemoryDevice {
    constructor() {
      this.chunks = [];
      this.filename = null;
    }
    open(filename) {
      this.filename = filename;
      this.chunks = [];
      console.log(TAG, "MemoryDevice opened for", filename);
    }
    onwrite(filename, position, data) {
      this.chunks.push({ pos: position, data: new Uint8Array(data) });
    }
    close(filename) {
      this.chunks.sort((a, b) => a.pos - b.pos);
      let size = 0;
      for (const c of this.chunks) size += c.data.length;
      const out = new Uint8Array(size);
      let offset = 0;
      for (const c of this.chunks) {
        out.set(c.data, offset);
        offset += c.data.length;
      }
      console.log(TAG, "MemoryDevice closed, total MP4 size:", size, "bytes");
      return out.buffer;
    }
  }

  function getExt(format) {
    if (format === "flv") return "flv";
    return "ts";
  }

  async function processSegment(y, fmtCtx, streams, pkt, hasAudio, hasVideo, audioStream, videoStream) {
    const [ret, packetsByIndex] = await y.ff_read_frame_multi(fmtCtx, pkt);
    if (ret !== y.AVERROR_EOF) return { ok: false };
    const packets = [];
    if (hasAudio && audioStream) {
      const list = packetsByIndex[audioStream.index] || [];
      for (const p of list) p.stream_index = 0;
      packets.push({ list, pkt });
    }
    if (hasVideo && videoStream) {
      const list = packetsByIndex[videoStream.index] || [];
      for (const p of list) p.stream_index = hasAudio ? 1 : 0;
      packets.push({ list, pkt });
    }
    return { ok: true, packets };
  }

  async function runTranscode(id, format, segments) {
    if (!segments || segments.length === 0) throw new Error("No segments");
    console.log(TAG, `runTranscode id=${id} format=${format} segments=${segments.length}`);

    console.log(TAG, "loading libav...");
    const y = await getLibav();

    const device = new MemoryDevice();
    device.open(OUTPUT_FILENAME);
    y.onwrite = device.onwrite.bind(device);

    const ext = getExt(format);

    // ── Segment 0: demux + init muxer + write header ──
    console.log(TAG, `[seg 0] writing ${segments[0].byteLength} bytes to virtual FS`);
    const tmp0 = crypto.randomUUID() + ".tmp";
    await y.writeFile(tmp0, new Uint8Array(segments[0]));

    console.log(TAG, "[seg 0] ff_init_demuxer_file:", tmp0);
    let [fmtCtx, streams] = await y.ff_init_demuxer_file(tmp0);

    const videoStream = streams.find((s) => s.codec_type === y.AVMEDIA_TYPE_VIDEO);
    const audioStream = streams.find((s) => s.codec_type === y.AVMEDIA_TYPE_AUDIO);
    console.log(TAG, "[seg 0] streams found — video:", !!videoStream, "audio:", !!audioStream);

    if (!videoStream && !audioStream) {
      await y.avformat_close_input_js(fmtCtx);
      await y.unlink(tmp0);
      throw new Error("No video or audio stream in first segment");
    }

    const codecpars = [];
    if (audioStream)
      codecpars.push([
        audioStream.codecpar,
        audioStream.time_base_num,
        audioStream.time_base_den,
      ]);
    if (videoStream)
      codecpars.push([
        videoStream.codecpar,
        videoStream.time_base_num,
        videoStream.time_base_den,
      ]);
    console.log(TAG, "[seg 0] codecpars count:", codecpars.length);

    const muxOpts = {
      filename: OUTPUT_FILENAME,
      open: true,
      codecpars: true,
      device: true,
      format_name: "mp4",
    };
    console.log(TAG, "ff_init_muxer format=mp4 device=true");
    const [muxCtx, , muxDev] = await y.ff_init_muxer(muxOpts, codecpars);
    console.log(TAG, "muxer initialised");

    let err = await y.av_opt_set(muxCtx, "avoid_negative_ts", "make_zero", 0);
    if (err !== 0) {
      await y.ff_free_muxer(muxCtx, muxDev);
      await y.avformat_close_input_js(fmtCtx);
      await y.unlink(tmp0);
      throw new Error("av_opt_set failed");
    }
    console.log(TAG, "avformat_write_header...");
    err = await y.avformat_write_header(muxCtx, 0);
    if (err !== 0) {
      await y.ff_free_muxer(muxCtx, muxDev);
      await y.avformat_close_input_js(fmtCtx);
      await y.unlink(tmp0);
      throw new Error("avformat_write_header failed");
    }
    console.log(TAG, "avformat_write_header ok");

    const pkt = await y.av_packet_alloc();
    console.log(TAG, "[seg 0] reading packets...");
    const first = await processSegment(
      y,
      fmtCtx,
      streams,
      pkt,
      !!audioStream,
      !!videoStream,
      audioStream,
      videoStream
    );
    if (!first.ok) {
      await y.av_packet_free_js(pkt);
      await y.avformat_close_input_js(fmtCtx);
      await y.unlink(tmp0);
      await y.ff_free_muxer(muxCtx, muxDev);
      throw new Error("Bad first segment");
    }
    for (const { list, pkt: p } of first.packets) {
      console.log(TAG, "[seg 0] ff_write_multi packets:", list.length);
      await y.ff_write_multi(muxCtx, p, list);
    }

    await y.avformat_close_input_js(fmtCtx);
    await y.av_packet_free_js(pkt);
    await y.unlink(tmp0);
    console.log(TAG, "[seg 0] done, tmp removed");

    // ── Segments 1..n-1 ──
    for (let i = 1; i < segments.length; i++) {
      if (abortId === id) {
        console.log(TAG, `abort requested at segment ${i}`);
        await y.ff_free_muxer(muxCtx, muxDev);
        throw new Error("Aborted");
      }
      console.log(TAG, `[seg ${i}/${segments.length - 1}] writing ${segments[i].byteLength} bytes`);
      const tmp = crypto.randomUUID() + ".tmp";
      await y.writeFile(tmp, new Uint8Array(segments[i]));
      [fmtCtx, streams] = await y.ff_init_demuxer_file(tmp);
      const vs = streams.find((s) => s.codec_type === y.AVMEDIA_TYPE_VIDEO);
      const as = streams.find((s) => s.codec_type === y.AVMEDIA_TYPE_AUDIO);
      const pkt2 = await y.av_packet_alloc();
      const next = await processSegment(y, fmtCtx, streams, pkt2, !!as, !!vs, as, vs);
      await y.avformat_close_input_js(fmtCtx);
      await y.av_packet_free_js(pkt2);
      await y.unlink(tmp);
      if (!next.ok) {
        console.warn(TAG, `[seg ${i}] processSegment returned ok=false`);
        await y.ff_free_muxer(muxCtx, muxDev);
        throw new Error("Bad segment " + i);
      }
      for (const { list, pkt: p } of next.packets) {
        console.log(TAG, `[seg ${i}] ff_write_multi packets:`, list.length);
        await y.ff_write_multi(muxCtx, p, list);
      }
    }

    // ── Finalise ──
    console.log(TAG, "av_write_trailer...");
    err = await y.av_write_trailer(muxCtx);
    if (err !== 0) {
      await y.ff_free_muxer(muxCtx, muxDev);
      throw new Error("av_write_trailer failed");
    }
    console.log(TAG, "av_write_trailer ok");

    console.log(TAG, "ff_free_muxer...");
    await y.ff_free_muxer(muxCtx, muxDev);
    console.log(TAG, "muxer freed");

    const mp4Buffer = device.close(OUTPUT_FILENAME);
    console.log(TAG, "transcode complete, MP4 buffer size:", mp4Buffer.byteLength);
    return mp4Buffer;
  }

  self.onmessage = async function (e) {
    const d = e.data;
    if (d.type === "abort") {
      console.log(TAG, "abort message received for id:", d.id);
      abortId = d.id ?? null;
      return;
    }
    if (d.type !== "transcode") return;
    const { id, format, segments } = d;
    console.log(TAG, `transcode message received id=${id} format=${format} segments=${segments?.length}`);
    abortId = null;
    try {
      const mp4Buffer = await runTranscode(id, format || "ts", segments);
      abortId = null;
      console.log(TAG, `posting 'done' id=${id}`);
      self.postMessage({ type: "done", id, data: mp4Buffer }, [mp4Buffer]);
    } catch (err) {
      abortId = null;
      console.error(TAG, `transcode error id=${id}:`, err);
      self.postMessage({
        type: "error",
        id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
})();
