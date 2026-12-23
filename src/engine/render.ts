// The edited media, rendered in the page with WebCodecs (Mediabunny): every
// kept range is decoded, moved up the timeline and encoded again, so cuts are
// exact to the frame. Nothing is uploaded. Video becomes MP4 (H.264, or VP9 /
// AV1 when the browser cannot encode H.264); audio alone becomes M4A.

import {
  ALL_FORMATS,
  type AudioSample,
  AudioSampleSink,
  AudioSampleSource,
  BlobSource,
  BufferTarget,
  getFirstEncodableAudioCodec,
  getFirstEncodableVideoCodec,
  Input,
  Mp4OutputFormat,
  Output,
  QUALITY_HIGH,
  VideoSampleSink,
  VideoSampleSource,
} from "mediabunny";
import type { Range } from "../edl/index.ts";
import { tr } from "../i18n.ts";

export interface Rendered {
  blob: Blob;
  ext: "mp4" | "m4a";
  /** The file had sound the browser could not encode: it is not in the result. */
  muted: boolean;
}

/**
 * The part of a sound sample inside `[a, b)`. Samples hold about 20 ms and rarely start where a cut
 * ends: kept whole they each add a little sound, and after a hundred cuts the voice is seconds
 * behind the picture.
 */
export function clip(sample: AudioSample, a: number, b: number): AudioSample | null {
  const frame = (t: number) => Math.min(sample.numberOfFrames, Math.max(0, Math.round((t - sample.timestamp) * sample.sampleRate)));
  const [from, to] = [frame(a), frame(b)];
  if (from === 0 && to === sample.numberOfFrames) return sample;
  const part = to > from ? sample.trim(from, to) : null;
  sample.close();
  return part;
}

export async function renderCut(file: File, keeps: Range[], onProgress: (ratio: number) => void, signal: AbortSignal): Promise<Rendered> {
  if (!keeps.length) throw new Error(tr("Nothing would be left: everything is cut.", "Il ne resterait rien : tout est coupé."));
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  const vt = await input.getPrimaryVideoTrack();
  const at = await input.getPrimaryAudioTrack();
  if (!vt && !at) throw new Error(tr("This file has no track the browser can read.", "Ce fichier n'a aucune piste lisible par le navigateur."));
  const target = new BufferTarget();
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: "in-memory" }), target });
  let video: VideoSampleSource | null = null;
  let audio: AudioSampleSource | null = null;
  if (vt) {
    const codec = await getFirstEncodableVideoCodec(["avc", "vp9", "av1"], { width: vt.displayWidth, height: vt.displayHeight });
    if (!codec) throw new Error(tr("This browser cannot encode video. Try Chrome, Edge or Safari, or use the CLI command below.", "Ce navigateur ne sait pas encoder de vidéo. Essayez Chrome, Edge ou Safari, ou la commande CLI ci-dessous."));
    video = new VideoSampleSource({ codec, bitrate: QUALITY_HIGH });
    // A phone films upright by turning the picture: the edit must be turned the same way.
    output.addVideoTrack(video, { rotation: vt.rotation });
  }
  if (at) {
    const codec = await getFirstEncodableAudioCodec(["aac", "opus"], { numberOfChannels: at.numberOfChannels, sampleRate: at.sampleRate });
    if (codec) {
      audio = new AudioSampleSource({ codec, bitrate: QUALITY_HIGH });
      output.addAudioTrack(audio);
    } else if (!video) {
      throw new Error(tr("This browser cannot encode audio.", "Ce navigateur ne sait pas encoder d'audio."));
    }
  }
  await output.start();
  const total = keeps.reduce((n, [a, b]) => n + b - a, 0);
  const done = { video: 0, audio: 0 };
  const report = () => onProgress(Math.min(1, (video ? done.video : done.audio) / total));

  async function copy(sink: VideoSampleSink | AudioSampleSink, source: VideoSampleSource | AudioSampleSource, key: "video" | "audio") {
    let offset = 0;
    for (const [a, b] of keeps) {
      for await (const raw of sink.samples(a, b)) {
        if (signal.aborted) {
          raw.close();
          throw new DOMException("cancelled", "AbortError");
        }
        const sample = key === "audio" ? clip(raw as AudioSample, a, b) : raw;
        if (!sample) continue;
        // A frame that started before the range keeps its place at the range's start.
        sample.setTimestamp(offset + Math.max(0, sample.timestamp - a));
        await (source as VideoSampleSource).add(sample as never);
        sample.close();
        done[key] = offset + Math.min(b - a, Math.max(0, sample.timestamp - offset));
        report();
      }
      offset += b - a;
      done[key] = offset;
    }
    source.close();
  }

  try {
    // Both tracks at once, so the muxer can interleave without holding everything.
    await Promise.all([vt && video ? copy(new VideoSampleSink(vt), video, "video") : null, at && audio ? copy(new AudioSampleSink(at), audio, "audio") : null]);
    await output.finalize();
  } catch (e) {
    await output.cancel().catch(() => {});
    if ((e as Error).name === "RangeError") throw new Error(tr("The edited file is too large for the browser's memory. The CLI command below has no such limit.", "Le fichier monté est trop gros pour la mémoire du navigateur. La commande CLI ci-dessous n'a pas cette limite."));
    throw e;
  } finally {
    input.dispose();
  }
  onProgress(1);
  return { blob: new Blob([target.buffer!], { type: video ? "video/mp4" : "audio/mp4" }), ext: video ? "mp4" : "m4a", muted: !!at && !audio };
}
