<!-- repo-hero -->
<a href="https://noisemaker.graphics/"><img src="docs/hero.jpg" alt="Noisemaker for Three.js" width="100%"></a>

<sub>Open source from <a href="https://noisefactor.io">Noise Factor</a> &middot; <a href="https://github.com/noisefactorllc">more projects</a></sub>

# Noisemaker for Three.js

> Run **Noisemaker**'s procedural visuals in **three.js**.

> This package supports the "Export Shader Pipeline" feature in Noisedeck.app. The
> feature runs shader compositions on other platforms. Noise Factor derives this package
> from the upstream Noisemaker Engine project and tests it for pixel-level parity.

## What is this?

**Noisemaker** is a procedural visual engine. You write tiny text programs — chains of effects — and
it renders live, animated GPU textures:

```
search synth, filter
noise(scaleX: 60).bloom().write(o0)
render(o0)
```

That little language is Noisemaker's **DSL** (a domain-specific language for visuals). The original
engine runs in the browser at [noisedeck.app](https://noisedeck.app).

**Noisemaker for Three.js** runs that same engine in **three.js**, so you can use Noisemaker's ~210 effects
as live textures, materials, and backgrounds in any three.js scene.

The adapter runs Noisemaker's stable compiler and pipeline through `ThreeBackend`, which lets
the engine draw through three.js. The reviewed engine source lock and patch retain stable
upstream behavior while excluding experimental modules and language features.

The published reference and effect bundles are fetched from the Noisemaker CDN
([shaders.noisedeck.app](https://shaders.noisedeck.app)); locked source modules are fetched from
the upstream repository. This working cache stays ignored under `vendor/noisemaker/`.
The reproducible stable engine for export kits is committed under `export-kit/engine/`.

## What you can do with it

- **Generate animated textures** from a short program — noise, gradients, patterns, color grades,
  blurs, warps.
- **Run simulations on the GPU** — particle/agent systems (flocking, slime/physarum, diffusion) and
  fluid (navier–stokes).
- **Use the result anywhere a texture goes** — materials, scene backgrounds, sprites — via a
  `NoisemakerTexture`.
- **Post-process your scene** — drop a `NoisemakerPass` into an `EffectComposer` chain.
- **Render full-screen** — a `NoisemakerCanvas` for standalone visuals.

## Requirements

- **three.js ≥ 0.160** — a peer dependency, so you install it alongside.
- A **WebGL2** context — any modern browser. (Noisemaker's effects are WebGL2 shaders.)
- **Node.js** — to install and to fetch the engine.

## Install

```bash
npm install        # three + tooling
npm run vendor     # fetch and derive the reviewed stable engine
```

The `vendor` step prepares the engine and effect bundles the adapter drives.
After an engine sync, `node vendor/build-stable-kit.mjs` reproduces the export kit's engine;
`node vendor/build-stable-kit.mjs --check` verifies its committed bytes.

Then serve the repo root with any static server:

```bash
npx serve .        # or any static server, e.g. python3 -m http.server
```

Open `examples/texture-on-mesh.html` (or `examples/effect-composer-pass.html`) from the served
root. The examples are ES modules, so they must be served over HTTP — opening them via `file://`
will not work.

## Your first render

Serve the repo root (see Install above). Open an HTML page like this one.
An import map tells the browser where to find `three` (the adapter imports it by name).
The adapter itself loads from `/src/index.js`:

```html
<script type="importmap">
  { "imports": { "three": "/node_modules/three/build/three.module.js" } }
</script>
<canvas></canvas>
<script type="module">
  import { NoisemakerCanvas } from '/src/index.js'

  const nm = new NoisemakerCanvas(document.querySelector('canvas'), { width: 512, height: 512 })
  await nm.compile(`
    search synth, filter
    noise(seed: 1, scaleX: 50, scaleY: 50).bloom().write(o0)
    render(o0)
  `)

  function frame(t) {
    nm.renderFrame((t / 4000) % 1)
    requestAnimationFrame(frame)
  }
  requestAnimationFrame(frame)
</script>
```

**Every DSL program** has the same shape:

- Name the namespaces it uses (`search synth, filter`).
- Chain the effects.
- Write the result to an output surface (`.write(o0)`).
- Select a surface to show (`render(o0)`).

## Use it in your own three.js project

A `NoisemakerTexture` runs a DSL program offscreen and hands you a normal `THREE.Texture`. It shares
your renderer, so you can drop it onto any material:

```js
import { NoisemakerTexture } from '/src/index.js'   // served from the repo root (see Install)

const nmTex = new NoisemakerTexture(renderer, { width: 512, height: 512 })
await nmTex.compile('search synth\nnoise(octaves: 4, speed: 1).write(o0)\nrender(o0)')
material.map = nmTex.texture                 // a stable texture — set it once

// in your render loop:
nmTex.update((performance.now() / 6000) % 1)
```

To post-process an existing scene instead, use a `NoisemakerPass` in an `EffectComposer` chain.
Runnable examples: [`examples/texture-on-mesh.html`](examples/texture-on-mesh.html) and
[`examples/effect-composer-pass.html`](examples/effect-composer-pass.html).

The wrappers have no input methods of their own. Connect a program's inputs through the wrapper's
`pipeline` and `pipeline.backend` once `compile()` resolves:

```js
import { core } from '/src/engine-browser.js'

const p = nmTex.pipeline
// media(): an image, canvas, ImageBitmap, video or VideoFrame. Upload each video frame again.
const { width, height } = p.backend.updateTextureFromSource('imageTex_step_0', video)
p.setUniform('imageSize', [width, height])
// ...or bind a THREE.Texture that is already on the GPU, and set imageSize to its size.
// media() shows it the way three.js draws it on a mesh. It stays yours to dispose.
p.backend.setExternalTexture('imageTex_step_0', threeTexture)
// text(): draw the overlay into an output-sized canvas yourself.
p.backend.updateTextureFromSource('textTex_step_1', overlayCanvas)
// roll() and midi(): feed the state with midi.handleMessage(bytes).
const midi = new core.MidiState()
p.setMidiState(midi)
// scope() and spectrum(): feed the state with setWaveform() and setSpectrum().
// audio(): feed it with updateFromAnalyser() or setBands().
const audio = new core.AudioState()
p.setAudioState(audio)
// meshLoader(): RGBA Float32Arrays of width * height * 4, one texel per triangle-list vertex.
p.backend.uploadMeshData('mesh0', positions, normals, uvs, meshWidth, meshHeight, vertexCount)
```

- `compile()` resolves to the graph, whose `mediaSteps` lists each texture id a host feeds:
  `imageTex_step_<N>` or `textTex_step_<N>`, where N is the call's position among all calls in the
  program, counted from 0 with `write` calls included.
- `NoisemakerPass` binds the composer's input texture on every render to the `sourceId` you give
  it, or else to every `*_step_<N>` id of the program it compiles first.
- In the mesh data, a position texel is xyz with w = 1, a normal is xyz and a uv is xy. Fill the
  unused texels with zeros: every texel is drawn, whatever `vertexCount` says, and a triangle of
  zero texels draws nothing.
- `p.backend.destroyTexture(id)` disconnects a `media` or `text` texture, and `setMidiState(null)`
  disconnects MIDI. `setAudioState(null)` returns `audio()` to its minimum, but `scope` and
  `spectrum` keep the last arrays; the state's `resetAggregate()` sets the waveform to 0.5 and the
  spectrum to zeros.
- Each `compile()`, and each rebuild after a lost WebGL context, makes a new pipeline. Connect the
  inputs again after each one; `NoisemakerCanvas` calls its `onContextRestored` option after it
  recovers, and its `pipeline` is null there when it did not rebuild the program.
- An input that is not connected reads transparent black (`media`, `text`), an empty note grid
  (`roll`) or zeros (`scope`, `spectrum`). Without mesh data `meshRender` draws only its
  background. `midi()` and `audio()` automation take the `min` of that call, scaled from 0 to 1
  onto the parameter's range. Nothing warns.

## What works today

- **Essentially the whole published catalog renders** (~210 effects: 2D, 3D, particle/agent sims,
  and fluid) and is **pixel-identical to the web reference** — it's the same shaders running on the
  same WebGL2 driver. Coverage includes every compile-time `MODE`/`define`-selected variant of every
  effect that has one (artistic filters like `texture`, `strokes`, `hatch`, `halftone`, …), not just
  each effect's default.
- **Particle/agent sims and fluid (navier–stokes)** match exactly, even frame-by-frame over long
  runs.
- **3D effects work** — volumetric raymarching and cubemaps included.
- **Drop-in three.js wrappers** — `NoisemakerCanvas`, `NoisemakerTexture`, and `NoisemakerPass`.
- The only gaps are effects that need a **live external feed** — audio, video, a loaded OBJ mesh, or
  text rendering. (They still render correctly when given a fixed test input.)

How it is checked: every fixture, the stateful sweep and the live corpus are rendered through the
reference backend and through `ThreeBackend` in the same browser and must match. CI runs the full
set on Linux, macOS and Windows weekly and on manual dispatch, and only a green full run publishes
the export kit; a push runs lint and the unit tests.

## How it works

Noisemaker compiles a DSL program into a **render graph** — a normalized list of GPU passes — and
runs it through a small `Pipeline`. The pipeline asks a **backend** to do the actual GPU work:
allocate render targets, compile shaders, draw passes.

Because three.js is JavaScript + WebGL2 — exactly what the reference engine already targets — none of
that needed re-implementing. This adapter supplies one new backend, `ThreeBackend`, that maps the
engine's GPU calls onto three.js primitives (`WebGLRenderTarget`, `RawShaderMaterial`, a fullscreen
triangle, double-buffered surfaces). The compiler and pipeline are derived from locked upstream
source; the effect bundles retain the published shader bytes.

## Contributing

Contributions follow the Noise Factor [contributing policy](https://github.com/noisefactorllc/.github/blob/main/CONTRIBUTING.md) and
[Code of Conduct](https://github.com/noisefactorllc/.github/blob/main/CODE_OF_CONDUCT.md). The notes below cover this repository's own tooling.

The adapter drives the fetched CDN engine, so `npm run vendor` is the only setup. Then:

```bash
npm test           # capability + three.js resource checks
npm run parity     # diff every corpus program (the live noisedeck gallery) against the reference engine
```

Parity works by running the **same** CDN engine two ways — once through its own WebGL2 backend (the
"golden") and once through `ThreeBackend` (the candidate) — and comparing the rendered frames. Choose the harness for the coverage you need:

- For a single effect, run `node parity/timeseries.mjs
parity/programs/<effect>.dsl`.
- For stateful/continuous effects (navier–stokes, reaction-diffusion, agents), run `parity/sweep-stateful.sh`.
- For the full roster, run `node parity/sweep-programs.mjs`.
  This covers one fixture per effect, plus one per compile-time mode variant — 304 fixtures.

## Repo layout

```
src/         the adapter — public API, ThreeBackend, three.js wrappers
vendor/      fetch script + Node loader (the engine bytes are git-ignored)
parity/      parity harness, test programs, live corpus
examples/    runnable HTML examples
reference/   engine specs shared across all Noisemaker ports
```

## License

MIT (see [LICENSE](LICENSE)). Use of the Noisemaker and Noise Factor names in derivative products is
subject to the [Trademark Policy](TRADEMARK.md).

Copyright © 2026 Noise Factor LLC
