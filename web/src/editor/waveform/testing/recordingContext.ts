/** A Ctx2D that records what is drawn, for tests of the drawing code. */
import type { Ctx2D } from "../draw";

export interface DrawCall {
  readonly op: "fillRect" | "clearRect" | "rect" | "fill" | "fillText" | "setTransform" | "beginPath";
  readonly args: readonly (number | string)[];
  readonly fillStyle: string;
  readonly globalAlpha: number;
}

const styleName = (style: string | CanvasGradient | CanvasPattern): string => (typeof style === "string" ? style : "[gradient]");

export class RecordingContext implements Ctx2D {
  fillStyle: string | CanvasGradient | CanvasPattern = "#000";
  globalAlpha = 1;
  font = "10px sans-serif";
  textBaseline: CanvasTextBaseline = "alphabetic";
  textAlign: CanvasTextAlign = "start";
  readonly calls: DrawCall[] = [];
  /** Rects added to the current path, flushed into `filledRects` by fill(). */
  private path: number[][] = [];
  /** Every rect painted by fill(), with the style it was painted in. */
  readonly filledRects: { x: number; y: number; w: number; h: number; fillStyle: string; globalAlpha: number }[] = [];

  private record(op: DrawCall["op"], args: (number | string)[]): void {
    this.calls.push({ op, args, fillStyle: styleName(this.fillStyle), globalAlpha: this.globalAlpha });
  }

  setTransform(...args: unknown[]): void {
    this.record("setTransform", args.filter((a): a is number => typeof a === "number"));
  }
  clearRect(x: number, y: number, w: number, h: number): void {
    this.record("clearRect", [x, y, w, h]);
  }
  fillRect(x: number, y: number, w: number, h: number): void {
    this.record("fillRect", [x, y, w, h]);
  }
  beginPath(): void {
    this.path = [];
    this.record("beginPath", []);
  }
  rect(x: number, y: number, w: number, h: number): void {
    this.path.push([x, y, w, h]);
  }
  fill(): void {
    for (const [x = 0, y = 0, w = 0, h = 0] of this.path) {
      this.filledRects.push({ x, y, w, h, fillStyle: styleName(this.fillStyle), globalAlpha: this.globalAlpha });
    }
    this.record("fill", [this.path.length]);
  }
  fillText(text: string, x: number, y: number): void {
    this.record("fillText", [text, x, y]);
  }

  /** fillRect calls painted in `fillStyle`. */
  rectsIn(fillStyle: string): { x: number; y: number; w: number; h: number; globalAlpha: number }[] {
    return this.calls
      .filter((c) => c.op === "fillRect" && c.fillStyle === fillStyle)
      .map((c) => {
        const [x, y, w, h] = c.args as number[];
        return { x: x ?? 0, y: y ?? 0, w: w ?? 0, h: h ?? 0, globalAlpha: c.globalAlpha };
      });
  }

  texts(): string[] {
    return this.calls.filter((c) => c.op === "fillText").map((c) => String(c.args[0]));
  }

  reset(): void {
    this.calls.length = 0;
    this.filledRects.length = 0;
    this.path = [];
  }
}
