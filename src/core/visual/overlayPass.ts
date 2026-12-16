/**
 * audioMONASTRY · VisualMONK – gemeinsamer Overlay-Durchgang (V8.6 Text-/Logo-Ebene)
 * =================================================================================
 * Eine RGBA-Textur (2D-Canvas) wird mit Alpha-Blending über das fertige Bild gelegt. Genutzt vom Szenen-Renderer
 * (`webglRenderer.ts`, Browser und Pod ohne Medien) und von der Medien-Effektstufe (`mediaFx.ts`), damit Text und
 * Logo überall gleich aussehen. Die Textur wird nur bei Inhaltswechsel hochgeladen. Erwartet, dass Attribut 0 das
 * Vollbilddreieck (a_pos) liefert und Texturen 0/1 vom Aufrufer belegt sind (hier Einheit 2).
 */
type GL = WebGLRenderingContext | WebGL2RenderingContext;

const VERTEX = `attribute vec2 a_pos;
varying vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

const FRAGMENT = `precision mediump float;
varying vec2 v_uv;
uniform sampler2D u_tex;
uniform float u_opacity;
void main() {
  vec4 t = texture2D(u_tex, v_uv);
  gl_FragColor = vec4(t.rgb, t.a * u_opacity);
}`;

export interface OverlayPass {
  /** Textur setzen (nur bei Inhaltswechsel) oder `null` zum Entfernen. */
  set(source: TexImageSource | null): void;
  /** Zeichnet auf den Bildschirm (Framebuffer 0); tut nichts bei Deckkraft ≈ 0 oder ohne Textur. `restore` = Programm danach. */
  draw(opacity: number, width: number, height: number, restore: WebGLProgram | null): void;
  dispose(): void;
}

export function createOverlayPass(gl: GL): OverlayPass | null {
  const compile = (type: number, source: string): WebGLShader | null => {
    const s = gl.createShader(type);
    if (!s) return null;
    gl.shaderSource(s, source);
    gl.compileShader(s);
    return gl.getShaderParameter(s, gl.COMPILE_STATUS) ? s : null;
  };
  const vs = compile(gl.VERTEX_SHADER, VERTEX);
  const fs = compile(gl.FRAGMENT_SHADER, FRAGMENT);
  const program = gl.createProgram();
  const tex = gl.createTexture();
  if (!vs || !fs || !program || !tex) return null;
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.bindAttribLocation(program, 0, 'a_pos');
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
  const uTex = gl.getUniformLocation(program, 'u_tex');
  const uOpacity = gl.getUniformLocation(program, 'u_opacity');
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  let ready = false;

  return {
    set(source) {
      ready = false;
      if (!source) return;
      try {
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
        ready = true;
      } catch {
        ready = false;
      }
    },
    draw(opacity, width, height, restore) {
      if (!(opacity > 0.002) || !ready) return;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, width, height);
      gl.useProgram(program);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.uniform1i(uTex, 2);
      gl.uniform1f(uOpacity, Math.min(1, opacity));
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.disable(gl.BLEND);
      gl.useProgram(restore);
    },
    dispose() {
      try {
        gl.deleteTexture(tex);
        gl.deleteProgram(program);
        gl.deleteShader(vs);
        gl.deleteShader(fs);
      } catch {
        /* Kontext kann bereits verloren sein */
      }
    },
  };
}
