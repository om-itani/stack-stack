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

  /** Largest reading in the buffer; the vertical scale, held steady per push. */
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
    this.samples.push({ value: safe, at: now });
    // Drop anything older than the visible window, plus one so the curve always
    // reaches the left edge.
    const cutoff = now - WINDOW_MS;
    while (
      this.samples.length > 1 &&
      (this.samples[0].at < cutoff || this.samples.length > this.capacity)
    ) {
      this.samples.shift();
    }
    this.startAnimation();
  }

  /**
   * Redraw on every animation frame.
   *
   * The graph is not "animated" in the sense of easing toward a target; it is
   * simply re-plotted against a moving time window, so the curve scrolls and
   * the head advances at exactly the rate time passes. There is nothing to
   * overshoot, stall or snap back.
   */
  private startAnimation(): void {
    if (this.rafId !== null) {
      return;
    }
    const tick = (now: number): void => {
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
    this.draw(now);
  }

  /** Drop the series, e.g. when returning to the live view. */
  clear(): void {
    this.dispose();
    this.samples.length = 0;
    this.line.removeAttribute("d");
    this.area.removeAttribute("d");
  }

  private draw(now: number): void {
    const count = this.samples.length;
    if (count === 0) {
      return;
    }

    // The visible window is the last WINDOW_MS, ending at `now`. Every point's x
    // is derived from its timestamp against that window, so the curve slides
    // left smoothly and continuously instead of stepping per sample.
    // Before there is a full window of history, the left edge tracks the oldest
    // sample and the newest sits at the right, so the curve grows in from the
    // left. Once history fills the window, the left edge is pinned to
    // `now - WINDOW_MS` and the whole curve scrolls.
    const oldestAt = this.samples[0].at;
    const newestAt = this.samples[count - 1].at;
    const full = newestAt - oldestAt >= WINDOW_MS;
    const start = full ? now - WINDOW_MS : oldestAt;
    const span = full ? WINDOW_MS : Math.max(1, newestAt - oldestAt);

    // A fixed scale per push, not per frame: recomputing the max from the
    // animating values rescaled the whole graph vertically every frame, which
    // read as vertical shimmer.
    const max = this.options.max ?? Math.max(1, this.peak);
    const points: Point[] = this.samples.map((sample) => ({
      x: Math.max(0, Math.min(VIEW_W, ((sample.at - start) / span) * VIEW_W)),
      y: VIEW_H - Math.min(1, Math.max(0, sample.value / max)) * VIEW_H,
    }));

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
