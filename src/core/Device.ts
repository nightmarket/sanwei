import type { TierResult } from "detect-gpu";
import { isTouchDevice } from "../util/responsive";

export type GpuTier = 0 | 1 | 2 | 3;

export type QualityPreset = {
  /** Device pixel ratio actually applied. */
  dpr: number;
  /** Post-effect RT scale vs full-res (e.g. 0.5). */
  postScale: number;
  antialias: boolean;
  effects: boolean;
};

const DEFAULT_TIER: GpuTier = 1;

/** Past this the benchmark table still hasn't loaded, so fall back to the default tier. */
const DETECT_TIMEOUT_MS = 2000;

/** detect-gpu's benchmark tables ship with the app as on-demand chunks instead of coming from its CDN,
 * so a device loads only its own GPU family's, with no third-party round trip before the first frame.
 * Each table leads with its format version, which detect-gpu's own loader strips. */
async function loadBenchmarks(file: string) {
  const { default: table } = await import(`detect-gpu/dist/benchmarks/${file}`);
  return table.slice(1);
}

function clampTier(tier: number | undefined): GpuTier {
  if (tier === 0 || tier === 1 || tier === 2 || tier === 3) return tier;
  return DEFAULT_TIER;
}

function qualityFor(tier: GpuTier, isMobile: boolean): QualityPreset {
  const dprCap = Math.min(window.devicePixelRatio || 1, 2);
  switch (tier) {
    case 0:
      return { dpr: 1, postScale: 0.25, antialias: false, effects: false };
    case 1:
      return { dpr: 1, postScale: 0.5, antialias: false, effects: !isMobile };
    case 2:
    case 3:
      return { dpr: isMobile ? 1 : dprCap, postScale: 0.5, antialias: !isMobile, effects: true };
    default: {
      const _exhaustive: never = tier;
      throw new Error(`Unhandled GPU tier: ${_exhaustive}`);
    }
  }
}

class DeviceClass {
  isSingleton = true;

  gpuInfo: TierResult | null = null;
  isMobile = false;
  tier: GpuTier = DEFAULT_TIER;
  quality: QualityPreset = { dpr: 1, postScale: 0.5, antialias: false, effects: true };
  /** Device-wide pixel-ratio policy. Each SanweiApp seeds its `uPixelRatio` uniform from this. */
  pixelRatio = 1;
  private ready: Promise<void> | null = null;

  init() {
    this.ready ??= this.detect();
    return this.ready;
  }

  private async detect() {
    this.isMobile = isTouchDevice();
    let timer: ReturnType<typeof setTimeout> | null = null;
    // Reuse a caller-managed context so we can explicitly release it (prevents WebGL slot leaks on iOS).
    const probeCanvas = typeof document !== "undefined" ? document.createElement("canvas") : null;
    const glContext =
      probeCanvas?.getContext("webgl2", { failIfMajorPerformanceCaveat: false }) ??
      probeCanvas?.getContext("webgl", { failIfMajorPerformanceCaveat: false }) ??
      undefined;
    try {
      const { getGPUTier } = await import("detect-gpu");
      this.gpuInfo = await Promise.race([
        getGPUTier({ glContext, override: { loadBenchmarks } }),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), DETECT_TIMEOUT_MS);
        }),
      ]);
    } catch {
      this.gpuInfo = null;
    } finally {
      if (timer !== null) clearTimeout(timer);
      glContext?.getExtension("WEBGL_lose_context")?.loseContext();
    }
    this.tier = clampTier(this.gpuInfo?.tier);
    this.quality = qualityFor(this.tier, this.isMobile);
    this.pixelRatio = this.quality.dpr;
  }
}

export const Device = new DeviceClass();
