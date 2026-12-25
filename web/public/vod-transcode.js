// In-browser quality switching for archived MP4s.
// The original file is demuxed, decoded, scaled, and re-encoded locally, then played through Media Source Extensions.

const MP4BOX_SRC = "https://cdn.jsdelivr.net/npm/mp4box@0.5.4/dist/mp4box.all.min.js";
const MUXER_SRC = "https://cdn.jsdelivr.net/npm/mp4-muxer@5.2.1/build/mp4-muxer.js";
const FETCH_CHUNK = 8 * 1024 * 1024;
const BUFFER_AHEAD = 18;
const QUALITY_BITRATE = { 720: 2_500_000, 480: 1_200_000, 360: 700_000 };

let librariesPromise = null;

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[src="${src}"]`);
    if (existing) {
      if (existing.dataset.loaded === "1") resolve();
      else existing.addEventListener("load", () => resolve(), { once: true });
      return;
    }
    const script = document.createElement("script");
    script.src = src;
    script.onload = () => {
      script.dataset.loaded = "1";
      resolve();
    };
    script.onerror = () => reject(new Error(`Couldn't load ${src}`));
    document.head.append(script);
  });
}

function loadLibraries() {
  if (!librariesPromise) {
    librariesPromise = Promise.all([loadScript(MP4BOX_SRC), loadScript(MUXER_SRC)]).then(() => {
      if (!window.MP4Box || !window.Mp4Muxer || !window.DataStream) throw new Error("Transcoding libraries failed to load.");
    });
  }
  return librariesPromise;
}

export function canTranscode() {
  return typeof VideoDecoder === "function" && typeof VideoEncoder === "function" && typeof MediaSource === "function";
}

function even(value) {
  return Math.max(2, Math.round(value / 2) * 2);
}

function codecDescription(mp4, trackId) {
  const trak = mp4.getTrackById(trackId);
  for (const entry of trak?.mdia?.minf?.stbl?.stsd?.entries || []) {
    const box = entry.avcC || entry.hvcC || entry.vpcC || entry.av1C;
    if (!box) continue;
    const stream = new DataStream(undefined, 0, DataStream.BIG_ENDIAN);
    box.write(stream);
    return new Uint8Array(stream.buffer, 8);
  }
  return undefined;
}

async function pickEncoderConfig(width, height, bitrate, framerate) {
  const codecs = ["avc1.4d002a", "avc1.4d001f", "avc1.42001f", "avc1.640028"];
  for (const codec of codecs) {
    const config = {
      codec,
      width,
      height,
      bitrate,
      framerate,
      hardwareAcceleration: "prefer-hardware",
      avc: { format: "avc" },
      latencyMode: "realtime",
    };
    try {
      const support = await VideoEncoder.isConfigSupported(config);
      if (support.supported) return support.config || config;
    } catch {
      // Try the next codec string.
    }
  }
  throw new Error("This browser can't encode a lower-quality copy.");
}

class AppendQueue {
  constructor(sourceBuffer) {
    this.sourceBuffer = sourceBuffer;
    this.chunks = [];
    this.waiting = [];
    sourceBuffer.addEventListener("updateend", () => this.flush());
    sourceBuffer.addEventListener("error", () => this.reject(new Error("The lower-quality stream couldn't be buffered.")));
  }

  push(chunk) {
    this.chunks.push(chunk);
    this.flush();
  }

  flush() {
    if (this.sourceBuffer.updating || !this.chunks.length) return;
    try {
      this.sourceBuffer.appendBuffer(this.chunks.shift());
    } catch (err) {
      this.reject(err);
    }
  }

  reject(err) {
    const waiters = this.waiting.splice(0);
    for (const waiter of waiters) waiter.reject(err);
  }

  idle() {
    if (!this.sourceBuffer.updating && !this.chunks.length) return Promise.resolve();
    return new Promise((resolve, reject) => {
      this.waiting.push({ resolve, reject });
      const check = () => {
        if (this.sourceBuffer.updating || this.chunks.length) {
          this.sourceBuffer.addEventListener("updateend", check, { once: true });
          return;
        }
        const index = this.waiting.findIndex((waiter) => waiter.resolve === resolve);
        if (index >= 0) this.waiting.splice(index, 1);
        resolve();
      };
      this.sourceBuffer.addEventListener("updateend", check, { once: true });
    });
  }
}

/**
 * Plays a locally transcoded copy of `url` at `targetHeight`.
 * Resolves once the video element has a playable buffer. `timelineOffset` is the source timestamp of media time 0.
 */
export async function startTranscode({ url, video, targetHeight, startAt, duration, signal, onStatus }) {
  if (!canTranscode()) throw new Error("This browser can't transcode video locally.");
  onStatus?.("Reading the archived video so it can be transcoded in your browser…");
  await loadLibraries();
  if (signal.aborted) throw new DOMException("Aborted", "AbortError");

  const mp4 = MP4Box.createFile(true);
  const ready = Promise.withResolvers();
  mp4.onError = (err) => ready.reject(new Error(String(err)));
  mp4.onReady = (info) => ready.resolve(info);

  let fetchOffset = 0;
  let fileEnded = false;

  const readMore = async () => {
    if (fileEnded || signal.aborted) return false;
    const res = await fetch(url, {
      headers: { Range: `bytes=${fetchOffset}-${fetchOffset + FETCH_CHUNK - 1}` },
      signal,
    });
    if (!res.ok && res.status !== 206) throw new Error("Couldn't read the archived video.");
    const buffer = await res.arrayBuffer();
    if (!buffer.byteLength) {
      fileEnded = true;
      mp4.flush();
      return false;
    }
    buffer.fileStart = fetchOffset;
    const next = mp4.appendBuffer(buffer);
    fetchOffset = typeof next === "number" ? next : fetchOffset + buffer.byteLength;
    const contentRange = res.headers.get("content-range") || "";
    const rangeEnd = /bytes \d+-(\d+)\/(\d+)/.exec(contentRange);
    const reachedEnd = res.status === 200 || (rangeEnd && Number(rangeEnd[1]) + 1 >= Number(rangeEnd[2]));
    if (reachedEnd) {
      fileEnded = true;
      mp4.flush();
    }
    return true;
  };

  let info = null;
  ready.promise.then((value) => { info = value; }, () => {});
  while (!info && !signal.aborted) {
    const progressed = await readMore();
    if (info) break;
    if (!progressed) break;
  }
  info = info || await ready.promise;
  const videoTrack = info.videoTracks?.[0];
  if (!videoTrack) throw new Error("The archived video has no video track.");
  const audioTrack = info.audioTracks?.[0] || null;

  const sourceHeight = videoTrack.video.height;
  const sourceWidth = videoTrack.video.width;
  const height = even(Math.min(targetHeight, sourceHeight));
  const width = even(height * (sourceWidth / sourceHeight));
  const framerate = videoTrack.timescale && videoTrack.nb_samples && videoTrack.duration
    ? Math.max(1, Math.round(videoTrack.nb_samples / (videoTrack.duration / videoTrack.timescale)))
    : 30;
  const bitrate = QUALITY_BITRATE[targetHeight] || Math.round(1_200_000 * (height / 480));

  const description = codecDescription(mp4, videoTrack.id);
  const decoderConfig = {
    codec: videoTrack.codec,
    codedWidth: sourceWidth,
    codedHeight: sourceHeight,
    description,
  };
  const decoderSupport = await VideoDecoder.isConfigSupported(decoderConfig);
  if (!decoderSupport.supported) throw new Error("This browser can't decode the archived video.");

  const encoderConfig = await pickEncoderConfig(width, height, bitrate, Math.min(60, framerate));
  const outputCodec = encoderConfig.codec;
  const audioCodec = audioTrack?.codec || null;
  const mime = audioCodec
    ? `video/mp4; codecs="${outputCodec}, ${audioCodec}"`
    : `video/mp4; codecs="${outputCodec}"`;
  if (!MediaSource.isTypeSupported(mime)) throw new Error("This browser can't play the transcoded stream.");

  const mediaSource = new MediaSource();
  const objectUrl = URL.createObjectURL(mediaSource);
  video.src = objectUrl;
  await new Promise((resolve, reject) => {
    mediaSource.addEventListener("sourceopen", resolve, { once: true });
    video.addEventListener("error", () => reject(new Error("The transcoded stream couldn't start.")), { once: true });
  });
  if (signal.aborted) throw new DOMException("Aborted", "AbortError");
  mediaSource.duration = Math.max(1, duration || info.duration / info.timescale || 1);

  const sourceBuffer = mediaSource.addSourceBuffer(mime);
  const appendQueue = new AppendQueue(sourceBuffer);

  let timelineOffset = null;
  let encodedUntil = startAt;
  let lastAudioTimestamp = -1;
  let lastVideoTimestamp = -1;
  let muxerFailed = null;
  const pendingWrites = [];
  let nextWrite = 0;
  const flushWrites = () => {
    pendingWrites.sort((a, b) => a.position - b.position);
    while (pendingWrites.length && pendingWrites[0].position <= nextWrite) {
      const write = pendingWrites.shift();
      const skip = nextWrite - write.position;
      if (skip >= write.data.byteLength) continue;
      const chunk = skip ? write.data.subarray(skip) : write.data;
      appendQueue.push(chunk);
      nextWrite += chunk.byteLength;
    }
  };

  const muxer = new Mp4Muxer.Muxer({
    target: new Mp4Muxer.StreamTarget({
      onData: (data, position) => {
        pendingWrites.push({ position, data: data.slice() });
        flushWrites();
      },
    }),
    video: { codec: "avc", width, height, frameRate: Math.min(60, framerate) },
    audio: audioTrack
      ? {
          codec: "aac",
          numberOfChannels: audioTrack.audio.channel_count,
          sampleRate: audioTrack.audio.sample_rate,
        }
      : undefined,
    fastStart: "fragmented",
    minFragmentDuration: 1,
    firstTimestampBehavior: "cross-track-offset",
  });

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { alpha: false });

  let encoderError = null;
  const encoder = new VideoEncoder({
    output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
    error: (err) => {
      encoderError = err;
    },
  });
  encoder.configure(encoderConfig);

  let framesSinceKey = 0;
  const keyInterval = Math.max(1, Math.round(Math.min(60, framerate) * 2));
  const decoder = new VideoDecoder({
    output: (frame) => {
      try {
        if (signal.aborted) {
          frame.close();
          return;
        }
        ctx.drawImage(frame, 0, 0, width, height);
        const scaled = new VideoFrame(canvas, { timestamp: frame.timestamp, duration: frame.duration || undefined });
        const keyFrame = framesSinceKey === 0;
        framesSinceKey = (framesSinceKey + 1) % keyInterval;
        encoder.encode(scaled, { keyFrame });
        scaled.close();
        encodedUntil = Math.max(encodedUntil, frame.timestamp / 1e6);
      } finally {
        frame.close();
      }
    },
    error: (err) => {
      encoderError = err;
    },
  });
  decoder.configure(decoderConfig);

  const videoSamples = [];
  const audioSamples = [];
  let extractionDone = false;
  // start() emits the opening samples immediately; seek() then restarts extraction.
  // Ignore the pre-seek batch so timestamps stay in order.
  let acceptSamples = false;
  mp4.onSamples = (id, _user, samples) => {
    const last = samples[samples.length - 1];
    if (!acceptSamples) {
      if (last) mp4.releaseUsedSamples(id, last.number);
      return;
    }
    // Copy sample bytes before releaseUsedSamples reclaims the demuxer buffer.
    const copies = samples.map((sample) => ({
      is_sync: sample.is_sync,
      cts: sample.cts,
      duration: sample.duration,
      timescale: sample.timescale,
      data: sample.data.slice(),
    }));
    if (id === videoTrack.id) videoSamples.push(...copies);
    else if (audioTrack && id === audioTrack.id) audioSamples.push(...copies);
    if (last) mp4.releaseUsedSamples(id, last.number);
  };

  mp4.setExtractionOptions(videoTrack.id, null, { nbSamples: 24 });
  if (audioTrack) mp4.setExtractionOptions(audioTrack.id, null, { nbSamples: 48 });
  mp4.start();
  // start() emits the opening samples before the seek. Drop those, then accept the seeked samples.
  videoSamples.length = 0;
  audioSamples.length = 0;
  acceptSamples = true;
  // Seek after start so extraction begins at the keyframe for this timestamp.
  const seek = mp4.seek(Math.max(0, startAt), true);
  if (typeof seek === "number") fetchOffset = seek;
  else if (seek && typeof seek.offset === "number") fetchOffset = seek.offset;
  fileEnded = false;

  const bufferedAhead = () => {
    if (!video.buffered.length) return 0;
    const t = video.currentTime || 0;
    for (let i = 0; i < video.buffered.length; i++) {
      if (t >= video.buffered.start(i) - 0.25 && t <= video.buffered.end(i) + 0.25) {
        return video.buffered.end(i) - t;
      }
    }
    return Math.max(0, video.buffered.end(video.buffered.length - 1) - t);
  };

  const pump = async () => {
    try {
      while (!signal.aborted) {
        if (encoderError) throw encoderError;
        if (muxerFailed) throw muxerFailed;

        while (videoSamples.length && decoder.decodeQueueSize < 6 && encoder.encodeQueueSize < 6) {
          const sample = videoSamples.shift();
          const timestamp = Math.round((sample.cts * 1e6) / sample.timescale);
          if (timestamp <= lastVideoTimestamp) continue;
          if (timelineOffset == null && !sample.is_sync) continue;
          lastVideoTimestamp = timestamp;
          if (timelineOffset == null) timelineOffset = sample.cts / sample.timescale;
          decoder.decode(new EncodedVideoChunk({
            type: sample.is_sync ? "key" : "delta",
            timestamp,
            duration: Math.round((sample.duration * 1e6) / sample.timescale),
            data: sample.data instanceof Uint8Array ? sample.data : new Uint8Array(sample.data),
          }));
        }

        const videoTime = encodedUntil;
        while (audioSamples.length && audioTrack) {
          const sample = audioSamples[0];
          const sampleTime = sample.cts / sample.timescale;
          if (sampleTime > videoTime + 0.4 && !extractionDone) break;
          audioSamples.shift();
          if (timelineOffset != null && sampleTime + 0.05 < timelineOffset) continue;
          const timestamp = Math.round((sample.cts * 1e6) / sample.timescale);
          if (timestamp <= lastAudioTimestamp) continue;
          lastAudioTimestamp = timestamp;
          muxer.addAudioChunkRaw(
            sample.data instanceof Uint8Array ? sample.data : new Uint8Array(sample.data),
            "key",
            timestamp,
            Math.round((sample.duration * 1e6) / sample.timescale),
          );
        }

        const ahead = (timelineOffset == null ? 0 : encodedUntil - timelineOffset) - (video.currentTime || 0);
        if (bufferedAhead() >= BUFFER_AHEAD && ahead >= BUFFER_AHEAD) {
          onStatus?.("");
          await new Promise((resolve) => setTimeout(resolve, 250));
          continue;
        }

        if (videoSamples.length < 8 && audioSamples.length < 16 && !fileEnded) {
          onStatus?.(bufferedAhead() < 1 ? `Transcoding ${height}p in your browser…` : "");
          await readMore();
          continue;
        }

        if (!videoSamples.length && !audioSamples.length && fileEnded && decoder.decodeQueueSize === 0 && encoder.encodeQueueSize === 0) {
          await decoder.flush();
          await encoder.flush();
          muxer.finalize();
          await appendQueue.idle();
          if (mediaSource.readyState === "open") mediaSource.endOfStream();
          extractionDone = true;
          onStatus?.("");
          return;
        }

        await new Promise((resolve) => setTimeout(resolve, 15));
      }
    } catch (err) {
      if (signal.aborted || err?.name === "AbortError") return;
      muxerFailed = err;
      onStatus?.(err.message || "In-browser transcoding failed.");
      video.dispatchEvent(new Event("error"));
    }
  };

  const pumping = pump();

  await new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (signal.aborted) {
        clearInterval(timer);
        reject(new DOMException("Aborted", "AbortError"));
        return;
      }
      if (muxerFailed || encoderError) {
        clearInterval(timer);
        reject(muxerFailed || encoderError);
        return;
      }
      if (video.readyState >= 2 && video.buffered.length && timelineOffset != null) {
        clearInterval(timer);
        const localStart = Math.max(0, startAt - timelineOffset);
        if (localStart > 0.05) video.currentTime = localStart;
        resolve();
      } else if (Date.now() - started > 45000) {
        clearInterval(timer);
        reject(new Error("The browser transcode took too long to start."));
      }
    }, 100);
  });

  onStatus?.("");
  return {
    timelineOffset: timelineOffset || 0,
    stop() {
      try { decoder.close(); } catch {}
      try { encoder.close(); } catch {}
      URL.revokeObjectURL(objectUrl);
    },
    done: pumping,
  };
}
