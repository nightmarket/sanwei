import type { PaneOptions } from "@nightmarket/tiao/core";
import { AdaptivePixelRatio } from "./AdaptivePixelRatio";
import { AssetManager } from "./AssetManager";
import { CameraManager } from "./CameraManager";
import { Device } from "./Device";
import type { DebugContext, DebugInitResult } from "./debugHelpers";
import { type AppUniformsShape, createAppUniforms, getGlobalUniforms } from "./globalUniformsAdapter";
import { Input } from "./Input";
import { Mouse } from "./Mouse";
import { type FrameRate, FrameState, RAF, RAF_ORDER } from "./RAF";
import { RendererManager, type RendererSettings } from "./RendererManager";
import { SceneManager } from "./SceneManager";

let globalsReady: Promise<void> | null = null;
let tickingApps = 0;
let releaseGlobals: (() => void) | null = null;

/**
 * One-time process-wide setup shared by every app: the RAF loop, device/GPU
 * detection, window-level input, and the asset cache. Idempotent.
 */
function ensureGlobals() {
  globalsReady ??= (async () => {
    RAF.init();
    await Device.init();
    Mouse.init();
    AssetManager.init();
    Input.init();
  })();
  return globalsReady;
}

function tickGlobals(frame: FrameState) {
  Mouse.update(frame);
  getGlobalUniforms().uTime.value += frame.delta;
}

/** Shared per-frame work runs only while some app ticks, so an idle page schedules no frames. */
function retainGlobalTick() {
  if (tickingApps++ > 0) return;
  releaseGlobals = RAF.subscribe(tickGlobals, { order: RAF_ORDER.INPUT, label: "sanwei:globals" });
}

function releaseGlobalTick() {
  if (--tickingApps > 0) return;
  releaseGlobals?.();
  releaseGlobals = null;
}

export type TickDesire = "stopped" | "running";
export type RectMode = "static" | "live";

export type SanweiAppOptions = {
  /** Unique per canvas — the RAF profiler label and the default debug pane id/title. */
  name: string;
  canvas: HTMLCanvasElement;
  /** A constructed (and, for WebGPU, initialized) renderer. */
  renderer: any;
  /** Optional frame-rate cap for this app's update loop. */
  fps?: FrameRate | null;
  /** Creates (or returns) the shared debug host. Scene panes are created per app. */
  initDebug?: () => Promise<DebugInitResult | null>;
  /** Reuse an existing debug host (e.g. the one the main app created). */
  debugContext?: DebugInitResult | null;
  /** Overrides for this app's debug pane (default id `debugger-<name>`, title from `name`). */
  debugPane?: PaneOptions;
  /** Initial renderer settings; the Renderer debug folder edits these. */
  rendererSettings?: Partial<RendererSettings>;
  /**
   * When true, unsubscribe from RAF while the canvas is offscreen or the tab is hidden.
   * Explicit `stop()` still wins. Default false.
   */
  pauseWhenHidden?: boolean;
  /**
   * `live` reads the canvas rect every frame. `static` caches it and refreshes on
   * resize/scroll. Default `live`.
   */
  rectMode?: RectMode;
  /** Render resolution that follows the frame rate: the pixel ratio steps between `min` and `max`,
   * starting from `Device.pixelRatio` (see `AdaptivePixelRatio`). Default off, a fixed ratio. */
  adaptivePixelRatio?: { min: number; max: number };
};

/** Canvas-local pointer state derived from the window-level `Mouse` singleton. */
export type AppPointer = {
  /** NDC relative to this app's canvas rect. Unclamped — beyond ±1 when the cursor is outside. */
  ndc: { x: number; y: number };
  /** True when the cursor is inside the canvas rect. */
  isOver: boolean;
};

/**
 * A self-contained engine instance bound to one canvas: renderer, scenes,
 * cameras, per-canvas uniforms, sizing, and a canvas-local pointer.
 *
 * Create via {@link createSanweiApp}. Multiple apps share one RAF loop and the
 * global singletons (Device, Mouse, AssetManager, Input). Optional
 * `pauseWhenHidden` gates the RAF subscription; `rectMode: "static"` caches the
 * pointer rect instead of reading it every frame.
 */
export class SanweiApp {
  readonly name: string;
  readonly canvas: HTMLCanvasElement;
  readonly uniforms: AppUniformsShape;
  readonly rendererManager: RendererManager;
  readonly scenes: SceneManager;
  readonly cameras: CameraManager;
  readonly pointer: AppPointer = { ndc: { x: 0, y: 0 }, isOver: false };
  /** This app's timing for the tick in progress (and the last one, between ticks). Scenes read it for
   * delta-scaled steps; all zeros until the first tick, so renders outside the loop stand still. */
  readonly frame = new FrameState();
  /** Resolves when the app is fully initialized (also returned by `createSanweiApp`). */
  ready: Promise<void>;

  debugContext: DebugContext | null = null;

  private fps: FrameRate | null;
  private unsubscribeTick: (() => void) | null = null;
  private initDebugFn?: () => Promise<DebugInitResult | null>;
  private sharedDebugContext: DebugInitResult | null = null;
  private debugPaneOptions: PaneOptions;
  private ownsDebugContext = false;
  private appPane: DebugContext["pane"] | null = null;
  private desire: TickDesire = "stopped";
  private ticking = false;
  private pauseWhenHidden: boolean;
  private rectMode: RectMode;
  private isIntersecting = true;
  private hasSize = false;
  /** An observed resize waiting for the next tick (`queueResize`). */
  private resizePending = false;
  private observedWidth: number | undefined = undefined;
  private observedHeight: number | undefined = undefined;
  private resizeObserver: ResizeObserver | null = null;
  private intersectionObserver: IntersectionObserver | null = null;
  private cachedRect: DOMRect | null = null;
  private rectDirty = true;
  private viewportWidth = 0;
  private viewportHeight = 0;
  private adaptiveOptions: SanweiAppOptions["adaptivePixelRatio"];
  private adaptivePixelRatio: AdaptivePixelRatio | null = null;
  private readyResolve!: () => void;

  constructor(options: SanweiAppOptions) {
    this.name = options.name;
    this.canvas = options.canvas;
    this.fps = options.fps ?? null;
    this.initDebugFn = options.initDebug;
    this.sharedDebugContext = options.debugContext ?? null;
    this.debugPaneOptions = options.debugPane ?? {};
    this.pauseWhenHidden = options.pauseWhenHidden ?? false;
    this.rectMode = options.rectMode ?? "live";
    this.adaptiveOptions = options.adaptivePixelRatio;

    this.uniforms = createAppUniforms();
    this.rendererManager = new RendererManager(this.uniforms, this.name, options.rendererSettings);
    this.rendererManager.renderer = options.renderer;
    this.scenes = new SceneManager(this);
    this.cameras = new CameraManager(this);

    this.ready = new Promise((resolve) => {
      this.readyResolve = resolve;
    });
  }

  /** The raw three.js renderer. */
  get renderer() {
    return this.rendererManager.renderer;
  }

  /** Render a scene with this app's renderer. Stops WebGPURenderer's private rAF loop if this app is paused,
   * since `renderer.render()` unconditionally calls `_animation.start()` in Three r187. */
  render(scene: any, camera: any) {
    this.rendererManager.render(scene, camera);
    if (!this.ticking) this.renderer._animation?.stop();
  }

  /** True between `start()` and `stop()`. Independent of visibility gating. */
  get isRunning() {
    return this.desire === "running";
  }

  async init() {
    await ensureGlobals();

    // WebGPURenderer.init() starts a private rAF that advances TSL's frame clock;
    // `syncTick` runs it only while this app ticks.
    this.renderer._animation?.stop();

    if (this.adaptiveOptions) {
      const { min, max } = this.adaptiveOptions;
      this.adaptivePixelRatio = new AdaptivePixelRatio(min, max, Device.pixelRatio);
    }
    this.uniforms.uPixelRatio.value = this.adaptivePixelRatio?.ratio ?? Device.pixelRatio;
    this.rendererManager.init({ canvas: this.canvas, renderer: this.rendererManager.renderer });

    const shared = this.sharedDebugContext ?? ((await this.initDebugFn?.()) || null);
    if (shared) {
      this.debugContext = this.bindDebugPane(shared);
      await this.rendererManager.initDebug(this.debugContext);
      await this.scenes.initDebug(this.debugContext);
      await this.cameras.initDebug(this.debugContext);
    }

    this.handleResize();
    if (this.canvas.parentElement) {
      this.resizeObserver = new ResizeObserver(this.queueResize);
      this.resizeObserver.observe(this.canvas.parentElement);
    }
    this.attachVisibility();
    this.attachRectListeners();

    this.readyResolve();
  }

  /**
   * Generic helper for initializing app objects: awaits `init()` (static or
   * instance) and wires `initDebug` when a debug context exists.
   */
  initClass = async (Class: any, ...args: any[]) => {
    let ret: any;

    if (Class.isSingleton) {
      Class.init && (await Class.init(...args));
      ret = Class;
    } else {
      ret = new Class(...args);
      if (ret.init) {
        await ret.init(...args);
      }
    }

    if (this.debugContext && ret.initDebug) {
      await ret.initDebug(this.debugContext);
    }

    return ret;
  };

  /** Subscribe this app's update loop to the shared RAF. */
  start() {
    this.desire = "running";
    this.syncTick();
  }

  /** Unsubscribe from the shared RAF. The last frame stays on the canvas. */
  stop() {
    this.desire = "stopped";
    this.syncTick();
  }

  update = (frame: FrameState) => {
    this.frame.copy(frame);
    const adaptive = this.adaptivePixelRatio;
    if (adaptive?.update(frame)) {
      this.uniforms.uPixelRatio.value = adaptive.ratio;
      this.resizePending = true;
    }
    if (this.resizePending) this.handleResize();
    if (!this.hasSize) return;
    this.updatePointer();
    this.cameras.update();
    this.scenes.render();
  };

  handleResize = () => {
    this.resizePending = false;
    this.viewportWidth = window.innerWidth;
    this.viewportHeight = window.innerHeight;
    const width = this.observedWidth;
    const height = this.observedHeight;
    this.observedWidth = undefined;
    this.observedHeight = undefined;
    this.hasSize = this.rendererManager.resize(width, height);
    this.rectDirty = true;
    if (!this.hasSize) return;
    // Cameras first: scenes size their passes and bounds from the camera's new aspect.
    this.cameras.resize();
    this.scenes.resize();
  };

  /** Resizing clears the canvas, and resize observers run after this frame's render, so a resize applied
   * there would paint the canvas blank. While the loop ticks, it waits for the next tick to resize and
   * redraw in one go; the old frame shows stretched meanwhile. */
  private queueResize = (entries?: ResizeObserverEntry[]) => {
    const rect = entries?.[0]?.contentRect;
    if (rect && rect.width > 0 && rect.height > 0) {
      this.observedWidth = Math.round(rect.width);
      this.observedHeight = Math.round(rect.height);
    }
    if (this.ticking) this.resizePending = true;
    else this.handleResize();
  };

  private syncTick() {
    const shouldTick = this.desire === "running" && this.isVisible();
    if (shouldTick === this.ticking) return;
    this.ticking = shouldTick;
    if (shouldTick) {
      retainGlobalTick();
      this.unsubscribeTick = RAF.subscribe(this.update, { fps: this.fps, order: RAF_ORDER.SCENE, label: this.name });
      this.renderer._animation?.start();
      this.adaptivePixelRatio?.pause();
    } else {
      this.unsubscribeTick?.();
      this.unsubscribeTick = null;
      releaseGlobalTick();
      this.renderer._animation?.stop();
      if (this.resizePending) this.handleResize();
    }
  }

  private isVisible() {
    if (!this.pauseWhenHidden) return true;
    return this.isIntersecting && !document.hidden;
  }

  private attachVisibility() {
    if (!this.pauseWhenHidden) return;
    this.intersectionObserver = new IntersectionObserver(
      (entries) => {
        this.isIntersecting = entries.some((entry) => entry.isIntersecting);
        this.syncTick();
      },
      { threshold: 0 }
    );
    this.intersectionObserver.observe(this.canvas);
    document.addEventListener("visibilitychange", this.onVisibilityChange);
  }

  private onVisibilityChange = () => {
    this.syncTick();
  };

  private attachRectListeners() {
    if (this.rectMode !== "static") return;
    window.addEventListener("scroll", this.markRectDirty, { capture: true, passive: true });
    window.visualViewport?.addEventListener("resize", this.markViewportDirty, { passive: true });
    window.visualViewport?.addEventListener("scroll", this.markRectDirty, { passive: true });
  }

  private markRectDirty = () => {
    this.rectDirty = true;
  };

  private markViewportDirty = () => {
    this.viewportWidth = window.innerWidth;
    this.viewportHeight = window.innerHeight;
    this.rectDirty = true;
  };

  /**
   * Map the window-level mouse NDC into this canvas's local NDC. Reads the
   * live rect when `rectMode === "live"`, or lazily refreshes on demand when `static`.
   */
  private updatePointer() {
    if (!Mouse.hasMoved) return;
    let rect: DOMRect | null;
    if (this.rectMode === "static") {
      if (this.rectDirty) {
        this.cachedRect = this.canvas.getBoundingClientRect();
        this.rectDirty = false;
      }
      rect = this.cachedRect;
    } else {
      rect = this.canvas.getBoundingClientRect();
    }
    if (!rect || rect.width === 0 || rect.height === 0) {
      this.pointer.isOver = false;
      return;
    }

    const vw = this.viewportWidth || window.innerWidth;
    const vh = this.viewportHeight || window.innerHeight;
    const clientX = ((Mouse.position.x + 1) / 2) * vw;
    const clientY = ((1 - Mouse.position.y) / 2) * vh;

    this.pointer.ndc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    this.pointer.ndc.y = -(((clientY - rect.top) / rect.height) * 2 - 1);
    this.pointer.isOver =
      clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom;
  }

  destroy() {
    this.stop();
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.intersectionObserver?.disconnect();
    this.intersectionObserver = null;
    document.removeEventListener("visibilitychange", this.onVisibilityChange);
    if (this.rectMode === "static") {
      window.removeEventListener("scroll", this.markRectDirty, { capture: true });
      window.visualViewport?.removeEventListener("resize", this.markViewportDirty);
      window.visualViewport?.removeEventListener("scroll", this.markRectDirty);
    }
    this.scenes.destroy();
    this.cameras.destroy();
    this.rendererManager.destroy();
    if (this.ownsDebugContext) {
      this.debugContext?.debug.dispose();
    } else {
      this.appPane?.dispose();
    }
    this.appPane = null;
    this.debugContext = null;
  }

  private bindDebugPane(shared: DebugInitResult): DebugContext {
    this.ownsDebugContext = !this.sharedDebugContext;
    const pane = shared.debug.createPane({
      id: `debugger-${this.name}`,
      title: paneTitle(this.name),
      ...this.debugPaneOptions,
    });
    this.appPane = pane;
    return {
      debug: shared.debug,
      pane,
      inspectorPane: pane,
    };
  }
}

function paneTitle(name: string) {
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/** Create and fully initialize a {@link SanweiApp} for one canvas. */
export async function createSanweiApp(options: SanweiAppOptions): Promise<SanweiApp> {
  const app = new SanweiApp(options);
  await app.init();
  return app;
}
