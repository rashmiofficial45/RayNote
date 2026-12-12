import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

interface ProcessSample {
  pid: number;
  start: number;
  cpuNs: number;
  footprintBytes: number;
  gpuNs: number | null;
}

export interface ResourceSample {
  uptimeNs: number;
  logicalCores: number;
  processes: ProcessSample[];
}

interface Usage {
  ramBytes: number;
  cpu: number | null;
  gpu: number | null;
}

export function measureUsage(sample: ResourceSample, previous?: ResourceSample): Usage {
  const ramBytes = sample.processes.reduce((sum, process) => sum + process.footprintBytes, 0);
  const usage: Usage = { ramBytes, cpu: null, gpu: null };
  if (!previous || sample.uptimeNs <= previous.uptimeNs ||
      sample.processes.length !== previous.processes.length) return usage;

  const elapsed = sample.uptimeNs - previous.uptimeNs;
  let cpuNs = 0;
  let gpuNs = 0;
  let hasGpu = true;
  for (const process of sample.processes) {
    const prior = previous.processes.find(p => p.pid === process.pid && p.start === process.start);
    if (!prior || process.cpuNs < prior.cpuNs) return usage;
    cpuNs += process.cpuNs - prior.cpuNs;
    if (process.gpuNs === null || prior.gpuNs === null || process.gpuNs < prior.gpuNs) {
      hasGpu = false;
    } else {
      gpuNs += process.gpuNs - prior.gpuNs;
    }
  }

  usage.cpu = 100 * cpuNs / elapsed / sample.logicalCores;
  usage.gpu = hasGpu ? 100 * gpuNs / elapsed : null;
  return usage;
}

function useResourceUsage() {
  const [usage, setUsage] = useState<Usage | null>(null);
  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    let disposed = false;
    let pending = false;
    let previous: ResourceSample | undefined;
    async function poll() {
      if (disposed || pending || document.hidden) return;
      pending = true;
      try {
        const sample = await invoke<ResourceSample>("get_resource_sample");
        if (!disposed && !document.hidden) {
          setUsage(measureUsage(sample, previous));
          previous = sample;
        }
      } catch {
        previous = undefined;
        if (!disposed) setUsage(null);
      } finally {
        pending = false;
      }
    }
    function onVisibilityChange() {
      previous = undefined;
      if (!document.hidden) void poll();
    }
    void poll();
    const timer = window.setInterval(poll, 2000);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      disposed = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);
  return usage;
}

export function ResourceUsageFooter() {
  const usage = useResourceUsage();
  return <div className="editor-resource-usage" title="RayNote physical memory footprint">
    RAM {usage ? `${Math.round(usage.ramBytes / 1_000_000).toLocaleString()} MB` : "—"}
  </div>;
}
