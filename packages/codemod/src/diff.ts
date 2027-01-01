// A small unified diff (line based, LCS), for --dry-run output. Source files are small enough for O(n*m) on the
// changed region; the common prefix and suffix are trimmed first, so a one-line import change costs nothing.

export function unifiedDiff(a: string, b: string, file: string, context = 2): string {
  if (a === b) return "";
  const A = a.split("\n");
  const B = b.split("\n");
  let pre = 0;
  while (pre < A.length && pre < B.length && A[pre] === B[pre]) pre++;
  let suf = 0;
  while (suf < A.length - pre && suf < B.length - pre && A[A.length - 1 - suf] === B[B.length - 1 - suf]) suf++;
  const a1 = A.slice(pre, A.length - suf);
  const b1 = B.slice(pre, B.length - suf);
  // LCS table on the middle part.
  const n = a1.length;
  const m = b1.length;
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = a1[i] === b1[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  type Op = { t: " " | "-" | "+"; s: string };
  const ops: Op[] = A.slice(0, pre).map((s) => ({ t: " " as const, s }));
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a1[i] === b1[j]) {
      ops.push({ t: " ", s: a1[i] });
      i++;
      j++;
    } else if (i < n && (j === m || dp[i + 1][j] >= dp[i][j + 1])) ops.push({ t: "-", s: a1[i++] });
    else ops.push({ t: "+", s: b1[j++] });
  }
  for (const s of A.slice(A.length - suf)) ops.push({ t: " ", s });
  // Group into hunks.
  const out = [`--- a/${file}`, `+++ b/${file}`];
  let k = 0;
  while (k < ops.length) {
    while (k < ops.length && ops[k].t === " ") k++;
    if (k >= ops.length) break;
    let start = Math.max(0, k - context);
    let end = k;
    for (;;) {
      while (end < ops.length && ops[end].t !== " ") end++;
      let gap = end;
      while (gap < ops.length && ops[gap].t === " ") gap++;
      if (gap < ops.length && gap - end <= context * 2) end = gap;
      else break;
    }
    const stop = Math.min(ops.length, end + context);
    let aLine = 1;
    let bLine = 1;
    for (let x = 0; x < start; x++) {
      if (ops[x].t !== "+") aLine++;
      if (ops[x].t !== "-") bLine++;
    }
    const hunk = ops.slice(start, stop);
    const aCount = hunk.filter((o) => o.t !== "+").length;
    const bCount = hunk.filter((o) => o.t !== "-").length;
    out.push(`@@ -${aLine},${aCount} +${bLine},${bCount} @@`);
    for (const o of hunk) out.push(o.t + o.s);
    k = stop;
    start = stop;
  }
  return out.join("\n") + "\n";
}
