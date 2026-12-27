// Lets an experiment stop one action at a named step. The process then waits to be killed.
export type Point = 'before-intent' | 'after-intent' | 'after-send' | 'after-effect' | 'after-record';
let armed: { point: Point; tag: string } | null = null;
const reached: string[] = [];

export const arm = (point: Point | null, tag = ''): void => { armed = point && { point, tag }; reached.length = 0; };
export const reachedList = (): string[] => reached;
export const armedAt = (point: Point, note: unknown): boolean => armed?.point === point && typeof note === 'string' && note.startsWith(armed.tag);
export async function failpoint(point: Point, note: unknown, onReached?: (s: string) => void): Promise<void> {
  if (!armedAt(point, note)) return;
  reached.push(String(note));
  onReached?.(String(note));
  await new Promise(() => setInterval(() => undefined, 60_000));
}
