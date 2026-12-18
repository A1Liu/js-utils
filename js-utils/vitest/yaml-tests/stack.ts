const isFrame = (line: string) => /^\s+at /.test(line);

/**
 * `stack` with `frame` as the caller of whatever threw: just above the first
 * frame from one of `callers`, else at the bottom. User code that threw stays
 * on top, so a failure's code frame shows the line that threw, then `frame`.
 */
export function insertCallerFrame(
  stack: string,
  frame: string,
  callers: Array<string>,
): string {
  const lines = stack.split("\n");
  const caller = lines.findIndex(
    (line) => isFrame(line) && callers.some((path) => line.includes(path)),
  );
  if (caller === -1) return `${stack}\n${frame}`;

  lines.splice(caller, 0, frame);
  return lines.join("\n");
}
