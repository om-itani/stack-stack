/**
 * Sparklines on a 100x28 viewBox, scaled to fit.
 *
 * The line is drawn as a Catmull-Rom spline (emitted as cubic beziers) rather
 * than a polyline, so a noisy series reads as a smooth curve instead of a
 * staircase. The fill under it is a vertical gradient that fades to transparent.
 */
const VIEW_W = 100;
const VIEW_H = 28;

/** The visible time span of the graph. */
const WINDOW_MS = 60_000;

export interface SparkOptions {
  /** Fixed upper bound (percentages); otherwise the window max is used. */
  max?: number;
  color?: string;
}

interface Point {
  x: number;
  y: number;
}

export class Sparkline {
  /*
   * The newest reading, and the value currently drawn for it.
   *
   * Samples arrive once a second, on a socket that is not perfectly regular.
   * Drawing straight to each reading produces a staircase, and easing over a
   * fixed window produces a freeze-then-jump whenever a sample is late. So the
   * drawn head chases the real one continuously, with a time-constant that
   * makes it converge in about one sample interval regardless of arrival times.
   */
  private readonly svg: SVGSVGElement;
  private readonly line: SVGPathElement;
  private readonly area: SVGPathElement;

  /*
   * Samples are stored with the time they arrived.
   *
   * Plotting against the array index means every new reading shifts the entire
   * curve one slot to the left in a single frame — a visible lurch once a
   * second no amount of spline smoothing can hide. Plotting against wall-clock
   * time instead lets the whole curve slide left continuously between samples,
   * because the x of every point is recomputed each frame from the same fixed
   * time window.
   */
  private readonly samples: { value: number; at: number }[] = [];
  private rafId: number | null = null;
  private headValue = 0;
  private scalePeak = 1;
  private lastFrameAt = 0;

  /** Largest reading in the buffer; the vertical scale, smoothed cleanly across frames. */
  private get peak(): number {
    let max = 0;
    for (const sample of this.samples) {
      if (sample.value > max) max = sample.value;
    }
    return max;
  }

  constructor(
    private readonly capacity = 60,
    private readonly options: SparkOptions = {},
  ) {
    const ns = "http://www.w3.org/2000/svg";
    const color = options.color ?? "#34d399";
    // Each instance needs its own gradient id or they would share the first one.
    const gradientId = `spark-${Math.random().toString(36).slice(2, 9)}`;

    this.svg = document.createElementNS(ns, "svg");
    this.svg.setAttribute("viewBox", `0 0 ${VIEW_W} ${VIEW_H}`);
    // "none" lets the graph stretch to whatever the panel width is.
    this.svg.setAttribute("preserveAspectRatio", "none");
    this.svg.setAttribute("class", "h-7 w-full");

    const defs = document.createElementNS(ns, "defs");
    const gradient = document.createElementNS(ns, "linearGradient");
    gradient.setAttribute("id", gradientId);
    gradient.setAttribute("x1", "0");
    gradient.setAttribute("y1", "0");
    gradient.setAttribute("x2", "0");
    gradient.setAttribute("y2", "1");
    const top = document.createElementNS(ns, "stop");
    top.setAttribute("offset", "0%");
    top.setAttribute("stop-color", color);
    top.setAttribute("stop-opacity", "0.38");
    const bottom = document.createElementNS(ns, "stop");
    bottom.setAttribute("offset", "100%");
    bottom.setAttribute("stop-color", color);
    bottom.setAttribute("stop-opacity", "0");
    gradient.append(top, bottom);
    defs.append(gradient);

    this.area = document.createElementNS(ns, "path");
    this.area.setAttribute("fill", `url(#${gradientId})`);
    this.area.setAttribute("stroke", "none");

    this.line = document.createElementNS(ns, "path");
    this.line.setAttribute("fill", "none");
    this.line.setAttribute("stroke", color);
    this.line.setAttribute("stroke-width", "1.5");
    this.line.setAttribute("stroke-linejoin", "round");
    this.line.setAttribute("stroke-linecap", "round");
    // Without this the 100x28 viewBox would scale the stroke width too.
    this.line.setAttribute("vector-effect", "non-scaling-stroke");

    this.svg.append(defs, this.area, this.line);
  }

  get element(): SVGSVGElement {
    return this.svg;
  }

  push(value: number): void {
    const safe = Number.isFinite(value) ? value : 0;
    const now = performance.now();
    if (this.samples.length === 0) {
      this.headValue = safe;
      this.scalePeak = Math.max(1, safe);
    }
    this.samples.push({ value: safe, at: now });
    // Drop anything older than the visible window, plus one so the curve always
    // reaches the left edge cleanly.
    const cutoff = now - WINDOW_MS;
    while (
      this.samples.length > 2 &&
      (this.samples[1].at < cutoff || this.samples.length > this.capacity)
    ) {
      this.samples.shift();
    }
    this.startAnimation();
  }

  /**
   * Redraw on every animation frame, gliding timestamps left continuously and
   * easing the newest sample and vertical scale so 1 Hz spikes never chunk.
   */
  private startAnimation(): void {
    if (this.rafId !== null) {
      return;
    }
    this.lastFrameAt = performance.now();
    const tick = (now: number): void => {
      if (!this.svg.isConnected || document.hidden) {
        this.rafId = null;
        return;
      }
      this.draw(now);
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  /** Stop the easing loop; call when the element goes away. */
  dispose(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  /** Replace the whole series at once, for a range fetched from the server. */
  set(values: number[]): void {
    this.dispose();
    this.samples.length = 0;
    const now = performance.now();
    const step = WINDOW_MS / Math.max(1, values.length - 1);
    values.slice(-this.capacity).forEach((value, index) => {
      this.samples.push({
        value: Number.isFinite(value) ? value : 0,
        at: now - WINDOW_MS + index * step,
      });
    });
    if (this.samples.length > 0) {
      this.headValue = this.samples[this.samples.length - 1].value;
      this.scalePeak = Math.max(1, this.peak);
    }
    this.draw(now, true);
  }

  /** Drop the series, e.g. when returning to the live view. */
  clear(): void {
    this.dispose();
    this.samples.length = 0;
    this.headValue = 0;
    this.scalePeak = 1;
    this.line.removeAttribute("d");
    this.area.removeAttribute("d");
  }

  private draw(now: number, immediate = false): void {
    const count = this.samples.length;
    if (count === 0) {
      return;
    }

    const dt = this.lastFrameAt ? Math.min(0.1, Math.max(0.001, (now - this.lastFrameAt) / 1000)) : 0.016;
    this.lastFrameAt = now;

    const latest = this.samples[count - 1].value;
    const targetPeak = this.options.max ?? Math.max(1, this.peak);
    if (immediate) {
      this.headValue = latest;
      this.scalePeak = targetPeak;
    } else {
      const alpha = 1 - Math.exp(-dt * 8);
      this.headValue += (latest - this.headValue) * alpha;
      const scaleAlpha = 1 - Math.exp(-dt * 5);
      this.scalePeak += (targetPeak - this.scalePeak) * scaleAlpha;
    }

    // Continuous time horizon: always anchor the right edge at `now` so the
    // curve glides left on every frame even during the initial 60s ramp-up.
    const oldestAt = this.samples[0].at;
    const span = immediate
      ? WINDOW_MS
      : Math.max(12_000, Math.min(WINDOW_MS, Math.max(now - oldestAt, 12_000)));
    const start = now - span;
    const max = Math.max(1, this.options.max ?? this.scalePeak);

    const points: Point[] = this.samples.map((sample, index) => {
      const val = index === count - 1 ? this.headValue : sample.value;
      return {
        x: Math.max(0, Math.min(VIEW_W, ((sample.at - start) / span) * VIEW_W)),
        y: VIEW_H - Math.min(1, Math.max(0, val / max)) * VIEW_H,
      };
    });

    if (!immediate && count >= 1 && points[count - 1].x < VIEW_W) {
      points.push({ x: VIEW_W, y: points[count - 1].y });
    }

    // Nothing to draw before the curve reaches the right edge; the head would
    // sit pinned to the border otherwise.
    if (points.length === 0) {
      return;
    }

    const curve = smoothPath(points);
    this.line.setAttribute("d", curve);

    const first = points[0];
    const last = points[points.length - 1];
    this.area.setAttribute(
      "d",
      `${curve} L ${last.x.toFixed(2)},${VIEW_H} L ${first.x.toFixed(2)},${VIEW_H} Z`,
    );
  }
}

/** Catmull-Rom through `points`, as cubic beziers with tension 1/6. */
function smoothPath(points: Point[]): string {
  if (points.length === 0) {
    return "";
  }
  if (points.length === 1) {
    return `M ${points[0].x.toFixed(2)},${points[0].y.toFixed(2)}`;
  }

  const clampY = (y: number): number => Math.min(VIEW_H, Math.max(0, y));
  const parts: string[] = [`M ${points[0].x.toFixed(2)},${points[0].y.toFixed(2)}`];

  for (let i = 0; i < points.length - 1; i++) {
    const p0 = points[i - 1] ?? points[i];
    const p1 = points[i];
    const p2 = points[i + 1];
    const p3 = points[i + 2] ?? p2;

    // Control points are clamped to the viewBox so a sharp step cannot make the
    // curve bulge outside the panel.
    const c1x = p1.x + (p2.x - p0.x) / 6;
    const c1y = clampY(p1.y + (p2.y - p0.y) / 6);
    const c2x = p2.x - (p3.x - p1.x) / 6;
    const c2y = clampY(p2.y - (p3.y - p1.y) / 6);

    parts.push(
      `C ${c1x.toFixed(2)},${c1y.toFixed(2)} ${c2x.toFixed(2)},${c2y.toFixed(2)} ` +
        `${p2.x.toFixed(2)},${p2.y.toFixed(2)}`,
    );
  }
  return parts.join(" ");
}
