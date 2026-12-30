import { Session } from "node:inspector";

// TEMPORARY (2026-12-30): finds which code holds the hourly runs up. Removed once it has.

interface Node { id: number; callFrame: { functionName: string; url: string; lineNumber: number; columnNumber: number }; children?: number[] }

let running = false;

export function profileOnce(ms = 100_000): void {
  // Only the runs on the hour are held up.
  if (running || process.env.VITEST || new Date().getUTCMinutes() >= 10) return;
  running = true;
  const s = new Session();
  s.connect();
  s.post("Profiler.enable");
  s.post("Profiler.setSamplingInterval", { interval: 5000 });
  s.post("Profiler.start");
  setTimeout(() => {
    s.post("Profiler.stop", (err, r) => {
      s.disconnect();
      if (err || !r) return console.log(JSON.stringify({ profile: { error: String(err) } }));
      const nodes = r.profile.nodes as unknown as Node[];
      const byId = new Map(nodes.map((n) => [n.id, n]));
      const parent = new Map<number, number>();
      for (const n of nodes) for (const c of n.children ?? []) parent.set(c, n.id);
      const name = (n: Node) => `${n.callFrame.functionName || "(anon)"}@${n.callFrame.url.split("/").pop()}:${n.callFrame.lineNumber + 1}:${n.callFrame.columnNumber}`;
      const self = new Map<string, number>();
      const incl = new Map<string, number>();
      const samples = r.profile.samples ?? [];
      const deltas = r.profile.timeDeltas ?? [];
      samples.forEach((id, i) => {
        const dt = (deltas[i] ?? 0) / 1000;
        let n: Node | undefined = byId.get(id);
        if (!n) return;
        self.set(name(n), (self.get(name(n)) ?? 0) + dt);
        const seen = new Set<string>();
        while (n) {
          const k = name(n);
          if (!seen.has(k)) incl.set(k, (incl.get(k) ?? 0) + dt);
          seen.add(k);
          const p = parent.get(n.id);
          n = p === undefined ? undefined : byId.get(p);
        }
      });
      const top = (m: Map<string, number>, k: number) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, k).map(([f, v]) => `${Math.round(v)}ms ${f}`);
      console.log(JSON.stringify({ profileSelf: top(self, 30) }));
      console.log(JSON.stringify({ profileInclusive: top(incl, 60) }));
    });
  }, ms).unref();
}
