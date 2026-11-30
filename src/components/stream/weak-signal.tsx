"use client";

import { LoaderCircle } from "lucide-react";
import { useEffect, useRef, type RefObject } from "react";
import { frozenMs, nextWidth } from "./weak-signal-steps";

// The picture of a live stream with a weak signal ("Sinyal lemah"), for the demo clips: a canvas over
// the video redraws it in few, coarse pixels, a few times per second, and now and then freezes with a
// spinner, as a phone on a poor connection looks. The video underneath is not touched (it keeps
// playing), so pausing, full screen and the status keep working. Reduced motion: no freezes, no spinner.

type WeakSignalProps = {
  video: RefObject<HTMLVideoElement | null>;
  /** How the video itself fits its frame. */
  fit: "cover" | "contain";
};

export function WeakSignal({ video, fit }: WeakSignalProps) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const spinner = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let timer: ReturnType<typeof setTimeout>;
    let step = 0;

    function draw() {
      const source = video.current;
      const target = canvas.current;
      const context = target?.getContext("2d");
      if (!source || !target || !context || source.readyState < 2 || source.videoWidth === 0) {
        timer = setTimeout(draw, 200);
        return;
      }
      target.width = nextWidth(step);
      target.height = Math.max(1, Math.round((target.width * source.videoHeight) / source.videoWidth));
      context.drawImage(source, 0, 0, target.width, target.height);
      const frozen = calm ? 0 : frozenMs(step);
      if (spinner.current) spinner.current.hidden = frozen === 0;
      step += 1;
      timer = setTimeout(draw, frozen || 280);
    }

    draw();
    return () => clearTimeout(timer);
  }, [video]);

  return (
    <span aria-hidden="true" data-weak-signal="" className="pointer-events-none absolute inset-0 block">
      <canvas
        ref={canvas}
        className={`absolute inset-0 size-full contrast-90 saturate-60 [image-rendering:pixelated] ${fit === "cover" ? "object-cover" : "object-contain"}`}
      />
      <span ref={spinner} hidden className="absolute inset-0 flex items-center justify-center bg-ink/20 [&[hidden]]:hidden">
        <LoaderCircle className="size-8 animate-spin text-card" />
      </span>
    </span>
  );
}
