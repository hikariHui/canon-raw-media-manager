import { useEffect, useRef, type RefObject } from "react";
import type { CubeLut } from "../utils/lut";

const VERTEX_SHADER = `#version 300 es
in vec2 aPosition;
out vec2 vTexCoord;

void main() {
  vTexCoord = (aPosition + 1.0) * 0.5;
  gl_Position = vec4(aPosition, 0.0, 1.0);
}
`;

const FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp sampler2D;
precision highp sampler3D;

in vec2 vTexCoord;
out vec4 outColor;
uniform sampler2D uVideo;
uniform sampler3D uLut;
uniform float uLutSize;
uniform float uIntensity;
uniform vec3 uDomainMin;
uniform vec3 uDomainMax;

void main() {
  vec4 source = texture(uVideo, vTexCoord);
  vec3 domainColor = clamp(
    (source.rgb - uDomainMin) / (uDomainMax - uDomainMin),
    0.0,
    1.0
  );
  vec3 lutCoord = (domainColor * (uLutSize - 1.0) + 0.5) / uLutSize;
  vec3 graded = texture(uLut, lutCoord).rgb;
  outColor = vec4(mix(source.rgb, graded, uIntensity), source.a);
}
`;

function createShader(
  gl: WebGL2RenderingContext,
  type: number,
  source: string,
) {
  const shader = gl.createShader(type);
  if (!shader) throw new Error("无法创建 WebGL 着色器");
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const message = gl.getShaderInfoLog(shader) || "着色器编译失败";
    gl.deleteShader(shader);
    throw new Error(message);
  }
  return shader;
}

function requireUniform(
  gl: WebGL2RenderingContext,
  program: WebGLProgram,
  name: string,
) {
  const location = gl.getUniformLocation(program, name);
  if (location === null) throw new Error(`缺少 WebGL 参数：${name}`);
  return location;
}

function throwOnGlError(gl: WebGL2RenderingContext, stage: string) {
  const error = gl.getError();
  if (error !== gl.NO_ERROR) {
    throw new Error(`${stage}（WebGL 0x${error.toString(16)}）`);
  }
}

interface RendererResources {
  gl: WebGL2RenderingContext;
  program: WebGLProgram;
  lutTexture: WebGLTexture;
  lutSizeLocation: WebGLUniformLocation;
  domainMinLocation: WebGLUniformLocation;
  domainMaxLocation: WebGLUniformLocation;
}

interface LutCanvasProps {
  videoRef: RefObject<HTMLVideoElement | null>;
  lut: CubeLut;
  intensity: number;
  enabled: boolean;
  onError: (message: string) => void;
}

export default function LutCanvas({
  videoRef,
  lut,
  intensity,
  enabled,
  onError,
}: LutCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const intensityRef = useRef(intensity);
  const enabledRef = useRef(enabled);
  const resourcesRef = useRef<RendererResources | null>(null);
  const resumeRenderingRef = useRef<() => void>(() => {});
  const stopRenderingRef = useRef<() => void>(() => {});
  const failRenderingRef = useRef<(error: unknown) => void>(() => {});
  intensityRef.current = intensity;
  enabledRef.current = enabled;

  useEffect(() => {
    const canvas = canvasRef.current;
    const video = videoRef.current;
    if (!canvas || !video) return;

    let frameId = 0;
    let disposed = false;
    let failed = false;
    let dirty = true;
    let previousIntensity = -1;
    let validatedFrame = false;
    const gl = canvas.getContext("webgl2", {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      // 保留暂停帧，避免 WebKit 在合成层切换后读到空缓冲。
      preserveDrawingBuffer: true,
    });

    const stop = () => {
      cancelAnimationFrame(frameId);
      frameId = 0;
    };
    const fail = (error: unknown) => {
      if (failed || disposed) return;
      failed = true;
      stop();
      const detail = error instanceof Error ? error.message : String(error);
      onError(`LUT 渲染失败，已显示原始画面：${detail}`);
    };
    stopRenderingRef.current = stop;
    failRenderingRef.current = fail;

    if (!gl) {
      fail(new Error("当前系统未提供 WebGL 2 支持"));
      return;
    }

    let program: WebGLProgram | null = null;
    let videoTexture: WebGLTexture | null = null;
    let lutTexture: WebGLTexture | null = null;
    let positionBuffer: WebGLBuffer | null = null;
    let vertexShader: WebGLShader | null = null;
    let fragmentShader: WebGLShader | null = null;

    const markDirty = () => {
      dirty = true;
    };
    video.addEventListener("loadeddata", markDirty);
    video.addEventListener("seeked", markDirty);
    const handleContextLost = (event: Event) => {
      event.preventDefault();
      fail(new Error("WebGL 上下文已丢失，请重试"));
    };
    canvas.addEventListener("webglcontextlost", handleContextLost);

    try {
      vertexShader = createShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
      fragmentShader = createShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
      program = gl.createProgram();
      if (!program) throw new Error("无法创建 WebGL 程序");
      gl.attachShader(program, vertexShader);
      gl.attachShader(program, fragmentShader);
      gl.linkProgram(program);
      gl.deleteShader(vertexShader);
      gl.deleteShader(fragmentShader);
      vertexShader = null;
      fragmentShader = null;
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        throw new Error(gl.getProgramInfoLog(program) || "WebGL 程序链接失败");
      }
      gl.useProgram(program);

      positionBuffer = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, positionBuffer);
      gl.bufferData(
        gl.ARRAY_BUFFER,
        new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
        gl.STATIC_DRAW,
      );
      const positionLocation = gl.getAttribLocation(program, "aPosition");
      gl.enableVertexAttribArray(positionLocation);
      gl.vertexAttribPointer(positionLocation, 2, gl.FLOAT, false, 0, 0);

      videoTexture = gl.createTexture();
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, videoTexture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

      lutTexture = gl.createTexture();
      if (!lutTexture) throw new Error("无法创建 LUT 纹理");
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_3D, lutTexture);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);

      gl.uniform1i(requireUniform(gl, program, "uVideo"), 0);
      gl.uniform1i(requireUniform(gl, program, "uLut"), 1);
      const intensityLocation = requireUniform(gl, program, "uIntensity");
      resourcesRef.current = {
        gl,
        program,
        lutTexture,
        lutSizeLocation: requireUniform(gl, program, "uLutSize"),
        domainMinLocation: requireUniform(gl, program, "uDomainMin"),
        domainMaxLocation: requireUniform(gl, program, "uDomainMax"),
      };

      gl.disable(gl.BLEND);
      gl.disable(gl.DEPTH_TEST);

      const render = () => {
        frameId = 0;
        if (disposed || failed || !enabledRef.current) return;
        try {
          const nextIntensity = intensityRef.current;
          const canDraw = video.readyState >= 2 && video.videoWidth > 0;
          const shouldDraw =
            canDraw &&
            (dirty ||
              previousIntensity !== nextIntensity ||
              (!video.paused && !video.ended));

          if (shouldDraw) {
            if (
              canvas.width !== video.videoWidth ||
              canvas.height !== video.videoHeight
            ) {
              canvas.width = video.videoWidth;
              canvas.height = video.videoHeight;
              gl.viewport(0, 0, canvas.width, canvas.height);
            }

            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, videoTexture);
            gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
            gl.texImage2D(
              gl.TEXTURE_2D,
              0,
              gl.RGBA,
              gl.RGBA,
              gl.UNSIGNED_BYTE,
              video,
            );
            gl.uniform1f(intensityLocation, nextIntensity);
            gl.drawArrays(gl.TRIANGLES, 0, 6);
            if (!validatedFrame) {
              throwOnGlError(gl, "视频帧渲染失败");
              validatedFrame = true;
            }
            previousIntensity = nextIntensity;
            dirty = false;
          }
        } catch (error) {
          fail(error);
          return;
        }
        if (enabledRef.current) frameId = requestAnimationFrame(render);
      };

      resumeRenderingRef.current = () => {
        dirty = true;
        if (frameId === 0 && enabledRef.current && !disposed && !failed) {
          frameId = requestAnimationFrame(render);
        }
      };
      resumeRenderingRef.current();
    } catch (error) {
      fail(error);
    }

    return () => {
      disposed = true;
      stop();
      video.removeEventListener("loadeddata", markDirty);
      video.removeEventListener("seeked", markDirty);
      canvas.removeEventListener("webglcontextlost", handleContextLost);
      gl.deleteTexture(videoTexture);
      gl.deleteTexture(lutTexture);
      gl.deleteBuffer(positionBuffer);
      gl.deleteProgram(program);
      gl.deleteShader(vertexShader);
      gl.deleteShader(fragmentShader);
      resourcesRef.current = null;
      resumeRenderingRef.current = () => {};
      stopRenderingRef.current = () => {};
      failRenderingRef.current = () => {};
    };
  }, [videoRef, onError]);

  // 更换 LUT 只上传新纹理和参数，不重建视频、shader 或 framebuffer。
  useEffect(() => {
    const resources = resourcesRef.current;
    if (!resources) return;
    const {
      gl,
      program,
      lutTexture,
      lutSizeLocation,
      domainMinLocation,
      domainMaxLocation,
    } = resources;
    try {
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_3D, lutTexture);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.texImage3D(
        gl.TEXTURE_3D,
        0,
        gl.RGBA,
        lut.size,
        lut.size,
        lut.size,
        0,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        lut.data,
      );
      throwOnGlError(gl, "LUT 纹理上传失败");
      gl.useProgram(program);
      gl.uniform1f(lutSizeLocation, lut.size);
      gl.uniform3fv(domainMinLocation, lut.domainMin);
      gl.uniform3fv(domainMaxLocation, lut.domainMax);
      resumeRenderingRef.current();
    } catch (error) {
      failRenderingRef.current(error);
    }
  }, [lut]);

  useEffect(() => {
    if (enabled) resumeRenderingRef.current();
    else stopRenderingRef.current();
  }, [enabled]);

  return (
    <canvas
      ref={canvasRef}
      className={`lut-video-canvas ${enabled ? "" : "is-hidden"}`}
      aria-label="已应用 LUT 的视频预览"
      aria-hidden={!enabled}
    />
  );
}
