import { DisplayP3ColorSpace, LinearDisplayP3ColorSpace } from "three/addons/math/ColorSpaces.js";
import { ColorManagement, LinearSRGBColorSpace, SRGBColorSpace, WebGPURenderer } from "three/webgpu";
import { Device } from "../core/Device";

export type CreateWebGPURendererOptions = {
  canvas: HTMLCanvasElement;
  antialias?: boolean;
  alpha?: boolean;
  forceWebGL?: boolean;
};

let sharedDevice: Promise<GPUDevice | null> | null = null;

/** `WebGPURenderer` copies images in as sRGB, which a P3 working space then reads as P3
 * (oversaturated). Only sRGB-transfer textures hold color; data textures upload untouched. */
function uploadImagesAsDisplayP3(queue: GPUQueue) {
  const copy = queue.copyExternalImageToTexture.bind(queue);
  queue.copyExternalImageToTexture = (source, destination, size) =>
    copy(
      source,
      destination.colorSpace !== DisplayP3ColorSpace && destination.texture.format.endsWith("-srgb")
        ? { ...destination, colorSpace: DisplayP3ColorSpace }
        : destination,
      size
    );
}

let outputColorSpace: PredefinedColorSpace = SRGBColorSpace;
/** Set when `setOutputColorSpace` pins a preview. A `(color-gamut: p3)` change clears it. */
let outputPinned = false;
let gamutMedia: MediaQueryList | undefined;
const taggedOutputs = new Map<HTMLCanvasElement, (space: PredefinedColorSpace) => void>();

function displayOutputColorSpace(): PredefinedColorSpace {
  return gamutMedia?.matches ? DisplayP3ColorSpace : SRGBColorSpace;
}

function applyOutputColorSpace(space: PredefinedColorSpace) {
  outputColorSpace = space;
  for (const apply of taggedOutputs.values()) apply(space);
}

/** Output follows the display, as in the wide-gamut example. The working space stays linear P3.
 * Unpack stays Display P3, so textures already uploaded into that space stay valid. */
function followDisplayGamut() {
  if (gamutMedia) return;
  gamutMedia = matchMedia("(color-gamut: p3)");
  if (!outputPinned) outputColorSpace = displayOutputColorSpace();
  gamutMedia.addEventListener("change", () => {
    outputPinned = false;
    applyOutputColorSpace(displayOutputColorSpace());
  });
}

/** `WebGPURenderer` leaves the canvas at sRGB, which shows P3 output washed out, and WebGL uploads
 * images as sRGB. The WebGPU context is configured lazily on the first render, so `configure` is
 * wrapped rather than called. Returns how to retag the canvas, or null where it can't be tagged. */
function tagCanvasColorSpace(
  canvas: HTMLCanvasElement,
  webgpu: boolean
): ((space: PredefinedColorSpace) => void) | null {
  if (webgpu) {
    const context = canvas.getContext("webgpu");
    if (!context) return null;
    const configure = context.configure.bind(context);
    let lastConfig: GPUCanvasConfiguration | null = null;
    context.configure = (configuration) => {
      lastConfig = configuration;
      return configure({ ...configuration, colorSpace: outputColorSpace });
    };
    return () => {
      const configuration = lastConfig ?? context.getConfiguration?.();
      if (configuration) context.configure(configuration);
    };
  }
  const gl = canvas.getContext("webgl2");
  if (!gl) return null;
  if ("unpackColorSpace" in gl) gl.unpackColorSpace = DisplayP3ColorSpace;
  else console.warn("sanwei: WebGL2 can't upload images as Display P3; they will look oversaturated");
  // Unpack follows the working space, so it stays Display P3 when output drops to sRGB.
  // The drawing buffer has to keep `display-p3`, as in three.js's wide-gamut example.
  gl.drawingBufferColorSpace = DisplayP3ColorSpace;
  if (gl.drawingBufferColorSpace !== DisplayP3ColorSpace) return null;
  return (space: PredefinedColorSpace) => {
    gl.drawingBufferColorSpace = space;
  };
}

/**
 * The canvas is drawn through an `-srgb` view of itself, so the GPU applies the sRGB curve as it writes
 * and blends in linear, and three outputs the linear form of the canvas's space. Where that's the working
 * space (Display P3 on a P3 screen, or sRGB without `display-p3`), three renders straight into the canvas
 * instead of into a full-size half-float buffer it copies over in a pass of its own; elsewhere its copy
 * converts only the primaries. For a renderer on a WebGPU device; returns false where it can't.
 */
function drawThroughSrgbView(renderer: WebGPURenderer, canvas: HTMLCanvasElement) {
  const { backend } = renderer;
  const context = canvas.getContext("webgpu");
  // three's types leave the backend's `utils` out.
  const utils = "utils" in backend ? backend.utils : null;
  if (!context || typeof utils !== "object" || utils === null || !("getPreferredCanvasFormat" in utils)) return false;
  const format = navigator.gpu.getPreferredCanvasFormat();
  const view: GPUTextureFormat = format === "rgba8unorm" ? "rgba8unorm-srgb" : "bgra8unorm-srgb";
  // Pipelines and the canvas's MSAA buffer follow the view; the canvas itself can't take an `-srgb` format.
  utils.getPreferredCanvasFormat = () => view;
  const configure = context.configure.bind(context);
  context.configure = (configuration) => configure({ ...configuration, format, viewFormats: [view] });
  const getCurrentTexture = context.getCurrentTexture.bind(context);
  const defaultViewDescriptor: GPUTextureViewDescriptor = { format: view };
  const nativeCreateView = GPUTexture.prototype.createView;
  const createSrgbView = function (this: GPUTexture, descriptor?: GPUTextureViewDescriptor) {
    return nativeCreateView.call(this, descriptor ? { ...descriptor, format: view } : defaultViewDescriptor);
  };
  context.getCurrentTexture = () => {
    const texture = getCurrentTexture();
    if (texture.createView !== createSrgbView) texture.createView = createSrgbView;
    return texture;
  };
  return true;
}

const linearOf = (space: PredefinedColorSpace) =>
  space === DisplayP3ColorSpace ? LinearDisplayP3ColorSpace : LinearSRGBColorSpace;

/** Pins every P3-capable canvas to `space`, e.g. to preview an sRGB screen from a P3 one. The
 * working space stays P3; sRGB output clips to the sRGB gamut like such a screen. The next
 * `(color-gamut: p3)` change follows the display again. */
export function setOutputColorSpace(space: PredefinedColorSpace) {
  outputPinned = true;
  applyOutputColorSpace(space);
}

function requestSharedDevice(): Promise<GPUDevice | null> {
  sharedDevice ??= (async () => {
    try {
      const adapter = await navigator.gpu.requestAdapter();
      if (!adapter) return null;
      const device = await adapter.requestDevice();
      if (ColorManagement.workingColorSpace === LinearDisplayP3ColorSpace) uploadImagesAsDisplayP3(device.queue);
      device.lost.then((info) => {
        console.warn("sanwei: GPU device lost", info.reason, info.message);
        sharedDevice = null;
      });
      return device;
    } catch (error) {
      console.warn("sanwei: failed to request GPU device", error);
      return null;
    }
  })();
  return sharedDevice;
}

export function hasGpuRendererSupport() {
  if (typeof navigator === "undefined") return false;
  if (navigator.gpu) return true;
  try {
    const gl = document.createElement("canvas").getContext("webgl2");
    if (!gl) return false;
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    return true;
  } catch {
    return false;
  }
}

/**
 * One WebGPURenderer per canvas, sharing a single GPUDevice when WebGPU is
 * available and falling back to the WebGL2 backend otherwise. GPU tier
 * detection and the device request run in parallel. With `@nightmarket/sanwei/display-p3`,
 * output is Display P3 when the context can present it and `(color-gamut: p3)` matches,
 * and sRGB otherwise. Dragging the window to another screen follows the media query.
 */
export async function createWebGPURenderer({ canvas, antialias, alpha, forceWebGL }: CreateWebGPURendererOptions) {
  const useWebGL = forceWebGL || !navigator.gpu;
  const [device] = await Promise.all([useWebGL ? null : requestSharedDevice(), Device.init()]);

  const renderer = new WebGPURenderer({
    canvas,
    antialias: antialias ?? Device.quality.antialias,
    alpha,
    ...(device ? { device } : { forceWebGL: true }),
  });
  await renderer.init();
  const srgbView = Boolean(device) && drawThroughSrgbView(renderer, canvas);
  const output = (space: PredefinedColorSpace) => (srgbView ? linearOf(space) : space);
  renderer.outputColorSpace = output(SRGBColorSpace);
  const retag =
    ColorManagement.workingColorSpace === LinearDisplayP3ColorSpace && tagCanvasColorSpace(canvas, Boolean(device));
  if (retag) {
    const apply = (space: PredefinedColorSpace) => {
      retag(space);
      renderer.outputColorSpace = output(space);
    };
    taggedOutputs.set(canvas, apply);
    followDisplayGamut();
    apply(outputColorSpace);
    const dispose = renderer.dispose.bind(renderer);
    renderer.dispose = () => {
      taggedOutputs.delete(canvas);
      return dispose();
    };
  }
  return renderer;
}
