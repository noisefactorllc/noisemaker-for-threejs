import { test } from 'node:test'
import assert from 'node:assert'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { bootEngine } from '../vendor/engine.mjs'

// Proves the PUBLISHED engine (fetched from the CDN by vendor/fetch.sh) runs in-repo: DSL text
// -> RenderGraph with GLSL program source, no GPU needed. The core ESM + effect mini-bundles are
// loaded behind a DOM shim (vendor/engine.mjs). Skips cleanly when the engine isn't fetched yet.
const CORE = fileURLToPath(new URL('../vendor/noisemaker/noisemaker-shaders-core.esm.js', import.meta.url))
const skip = existsSync(CORE) ? false : 'engine not fetched — run `bash vendor/fetch.sh` first'
const eng = skip ? null : await bootEngine()

const sourcePosition = (source, line, column) => {
  const matches = eng.core.lex(source).filter((token) => token.position.line === line && token.position.column === column)
  assert.equal(matches.length, 1)
  return { start: matches[0].position.start, end: matches[0].position.end }
}

test('compileGraph produces a GLSL render graph for solid', { skip }, () => {
  const g = eng.compileGraph('search synth\nsolid(color: [0.2, 0.6, 0.9]).write(o0)\nrender(o0)')
  assert.ok(Array.isArray(g.passes) && g.passes.length >= 1, 'has passes')
  assert.ok(g.programs && typeof g.programs === 'object', 'has programs')
  assert.ok(g.renderSurface, 'has a render surface')
  const withGlsl = Object.values(g.programs).find((p) => typeof (p.glsl || p.fragment) === 'string')
  assert.ok(withGlsl, 'a program carries GLSL source')
  assert.match(withGlsl.glsl || withGlsl.fragment, /void\s+main/, 'GLSL has a main()')
})

test('compileGraph handles multi-pass blur over noise (two namespaces)', { skip }, () => {
  const g = eng.compileGraph(
    'search synth, filter\nnoise(seed: 1, scaleX: 50, scaleY: 50)\n.blur(radiusX: 8, radiusY: 8)\n.write(o0)\nrender(o0)'
  )
  assert.ok(g.passes.length >= 2, 'blur expands to multiple passes')
  const effectProgs = Object.values(g.programs).filter((p) => p.glsl || p.fragment)
  assert.ok(effectProgs.length >= 1, 'effect programs carry GLSL')
})

test('compileGraph compiles chained variable alias to terminal write blit', { skip }, () => {
  const g = eng.compileGraph(
    'search synth, filter\nlet eff = rotate(1, 0.1)\nnoise().eff().write(o0)\nrender(o0)'
  )
  assert.equal(g.passes.length, 3, 'noise + rotate + write blit')
  assert.equal(g.passes[0].id, 'node_0_pass_0')
  assert.equal(g.passes[1].id, 'node_1_pass_0')
  assert.equal(g.passes[2].id, 'node_2_write_blit')
  assert.equal(g.passes[2].program, 'blit', 'terminal pass is blit')
  assert.equal(g.passes[2].inputs?.src, 'node_1_out')
  assert.equal(g.passes[2].outputs?.color, 'global_o0')
})

test('legacy MIDI note mode channels must be static integers from 1 to 16', { skip }, () => {
  const modes = ['noteChange', 'gateNote', 'gateVelocity', 'triggerNote', 'velocity']
  for (const mode of modes) {
    for (const channel of ['0', '17', '1.5', 'true', '"1"', 'osc()']) {
      const compiled = eng.core.compile(
        `search synth\nnoise(scaleX: midi(channel: ${channel}, mode: midiMode.${mode})).write(o0)`
      )
      assert.ok(
        compiled.diagnostics.some((d) => d.code === 'S001' || d.code === 'S002'),
        `${mode} channel ${channel} should produce a validation diagnostic`
      )
      assert.equal(
        compiled.plans[0].chain[0].args.scaleX._invalid,
        true,
        `${mode} channel ${channel} should keep the descriptor inert`
      )
    }
    for (const channel of [1, 16]) {
      const compiled = eng.core.compile(
        `search synth\nnoise(scaleX: midi(channel: ${channel}, mode: midiMode.${mode})).write(o0)`
      )
      assert.equal(compiled.diagnostics.length, 0, `${mode} channel ${channel} should remain valid`)
      assert.equal(compiled.plans[0].chain[0].args.scaleX.channel, channel, `${mode} channel ${channel} compiles`)
      assert.equal(compiled.plans[0].chain[0].args.scaleX._invalid, undefined)
    }
  }
})

test('Pipeline recreates textures on ThreeBackend when format changes', { skip }, async () => {
  const { ThreeBackend } = await import('../src/backend/three-backend.js')
  const mockRenderer = {
    getContext: () => ({
      MAX_DRAW_BUFFERS: 8,
      MAX_TEXTURE_SIZE: 8192,
      READ_FRAMEBUFFER_BINDING: 3,
      DRAW_FRAMEBUFFER_BINDING: 4,
      TEXTURE_BINDING_2D: 5,
      getParameter: () => 8,
      createFramebuffer: () => ({}),
      bindFramebuffer: () => {},
      deleteFramebuffer: () => {},
      createTexture: () => ({}),
      bindTexture: () => {},
      texImage2D: () => {},
      framebufferTexture2D: () => {},
      drawBuffers: () => {},
      checkFramebufferStatus: () => 30,
      deleteTexture: () => {},
      getError: () => 0,
    }),
    getRenderTarget: () => null,
    setRenderTarget: () => {},
    getClearColor: (target) => target,
    getClearAlpha: () => 1,
    setClearColor: () => {},
    clear: () => {},
  }
  const backend = new ThreeBackend(mockRenderer)
  const spec = { format: 'rgba32f', width: 100, height: 100 }
  const graph = {
    passes: [],
    textures: new Map([['node_0_state', spec]]),
  }
  const pipeline = new eng.Pipeline(graph, backend)
  pipeline.width = 100
  pipeline.height = 100
  pipeline.recreateTextures()
  const tex1 = backend.textures.get('node_0_state')
  assert.equal(tex1.format, 'rgba32f')

  spec.format = 'rgba16f'
  pipeline.recreateTextures()
  const tex2 = backend.textures.get('node_0_state')
  assert.equal(tex2.format, 'rgba16f')
  assert.notEqual(tex1, tex2, 'texture was recreated on format change')

  pipeline.recreateTextures()
  const tex3 = backend.textures.get('node_0_state')
  assert.equal(tex3, tex2, 'matching texture is reused without recreation')
})

test('compileGraph handles filter/adjust and rejects expired effects (bc, colorspace, hs)', { skip }, () => {
  const g = eng.compileGraph('search synth, filter\nnoise().adjust().write(o0)\nrender(o0)')
  assert.ok(Array.isArray(g.passes) && g.passes.length >= 1, 'adjust compiles')

  for (const eff of ['bc', 'colorspace', 'hs']) {
    const res = eng.core.compile(`search synth, filter\nnoise().${eff}().write(o0)`)
    assert.ok(
      res.diagnostics.some((d) => d.code === 'S001'),
      `expired effect ${eff} should produce unknown effect diagnostic S001`
    )
  }
})

test('public compiler rejects output surfaces outside o0-o7 in every DSL position', { skip }, () => {
  const cases = [
    {
      name: 'render target',
      source: 'search synth\nrender(o8)',
      expected: /^Output surface reference 'o8' is out of range; expected o0-o7 at line 2 col 8$/,
    },
    {
      name: 'read source',
      source: 'search synth\nread(o99).write(o0)',
      expected: /^Output surface reference 'o99' is out of range; expected o0-o7 at line 2 col 6$/,
    },
    {
      name: 'write target',
      source: 'search synth\nread(o0).write(o10)',
      expected: /^Output surface reference 'o10' is out of range; expected o0-o7 at line 2 col 16$/,
    },
  ]

  for (const { name, source, expected } of cases) {
    assert.throws(
      () => eng.core.compile(source),
      (error) => error instanceof SyntaxError && expected.test(error.message),
      `${name} should throw SyntaxError with expected message`
    )
  }
})

test('public compiler preserves o0 and o7 boundary behavior', { skip }, () => {
  const compiled = eng.core.compile('search synth\nread(o0).write(o7)\nrender(o7)')
  assert.deepEqual(compiled.plans[0].chain[0].args.tex, { kind: 'output', name: 'o0' })
  assert.deepEqual(compiled.plans[0].write, { kind: 'output', name: 'o7' })
  assert.equal(compiled.render, 'o7')

  const g = eng.compileGraph('search synth\nread(o0).write(o7)\nrender(o7)')
  assert.equal(g.renderSurface, 'o7')
})

test('output-shaped member segments and other reference families keep existing behavior', { skip }, () => {
  const compiled = eng.core.compile(
    'search synth\nlet low = foo.o0\nlet high = foo.o7\nlet extended = foo.o8\nlet many = foo.o99'
  )
  assert.deepEqual(
    compiled.vars.map(({ expr }) => expr.path),
    [['foo', 'o0'], ['foo', 'o7'], ['foo', 'o8'], ['foo', 'o99']]
  )

  const tokens = eng.core.lex('s99 vol99 geo99 xyz99 vel99 rgba99 mesh99')
  assert.deepEqual(
    tokens.map(({ type, lexeme }) => ({ type, lexeme })),
    [
      { type: 'SOURCE_REF', lexeme: 's99' },
      { type: 'VOL_REF', lexeme: 'vol99' },
      { type: 'GEO_REF', lexeme: 'geo99' },
      { type: 'XYZ_REF', lexeme: 'xyz99' },
      { type: 'VEL_REF', lexeme: 'vel99' },
      { type: 'RGBA_REF', lexeme: 'rgba99' },
      { type: 'MESH_REF', lexeme: 'mesh99' },
      { type: 'EOF', lexeme: '' },
    ]
  )
})

test('mutation introspection identifies builtins and rejects them as replacement targets', { skip }, () => {
  const compiled = eng.core.compile('search synth, filter\nnoise(10).write(o0)\nrender(o0)')
  const steps = eng.core.listSteps(compiled)
  assert.equal(steps.length, 2, 'listSteps includes the effect and structural write')
  assert.equal(steps[0].effectName, 'synth.noise', 'First step is noise')
  assert.equal(steps[0].kind, 'effect')
  assert.equal(steps[1].kind, 'builtin')
  assert.equal(steps[1].canReplaceWithStarter, false)
  assert.equal(steps[1].canReplaceWithNonStarter, false)

  const builtinSteps = compiled.plans[0].chain.filter((step) => step.builtin)
  assert.ok(builtinSteps.length >= 1, 'chain has builtin steps')
  for (const builtin of builtinSteps) {
    const replaceResult = eng.core.replaceEffect(compiled, builtin.temp, 'bloom')
    assert.equal(replaceResult.success, false, 'replaceEffect on builtin step should fail')
    assert.equal(replaceResult.error, `Step with index ${builtin.temp} not found`)

    const compatResult = eng.core.getCompatibleReplacements(compiled, builtin.temp)
    assert.equal(compatResult.success, false, 'getCompatibleReplacements on builtin step should fail')
    assert.equal(compatResult.error, `Step with index ${builtin.temp} not found`)
  }

  const validCompat = eng.core.getCompatibleReplacements(compiled, steps[0].stepIndex)
  assert.equal(validCompat.success, true, 'getCompatibleReplacements on user step should succeed')
  assert.ok(validCompat.compatible.includes('synth.solid'), 'compatible list should include starter effect')
})

test('DSL diagnostics preserve source columns across compiler positions', { skip }, () => {
  const result = eng.core.compile('search synth\n  read(123).write(o0)')
  const diagSummary = result.diagnostics.map(({ code, location }) => ({ code, location }))
  assert.deepEqual(diagSummary, [
    { code: 'S001', location: { line: 2, column: 3 } },
    { code: 'S005', location: { line: 2, column: 13 } },
  ])

  const inlineReadResult = eng.core.compile('search synth\n\n    noise().read(o0).write(o1)')
  const inlineReadDiag = inlineReadResult.diagnostics.find((d) => d.code === 'S001')
  assert.ok(inlineReadDiag, 'inline read produces S001 diagnostic')
  assert.deepEqual(inlineReadDiag.location, { line: 3, column: 13 })
})

test('DSL lexer attaches structured diagnostic payload with code, location, and span', { skip }, () => {
  const cases = [
    {
      src: '@noise()',
      code: 'L001',
      location: { line: 1, column: 1 },
      span: { start: 0, end: 1 }
    },
    {
      src: 'noise("unterminated)',
      code: 'L002',
      location: { line: 1, column: 7 },
      span: { start: 6, end: 20 }
    },
    {
      src: '/* unclosed comment\nnoise()',
      code: 'L003',
      location: { line: 1, column: 1 },
      span: { start: 0, end: 27 }
    },
    {
      src: 'search synth\nnoise().write(o8)',
      code: 'L004',
      location: { line: 2, column: 15 },
      span: { start: 27, end: 29 }
    }
  ]

  for (const c of cases) {
    assert.throws(
      () => eng.core.compile(c.src),
      (err) => {
        assert.ok(err instanceof SyntaxError, `Expected SyntaxError for ${c.code}`)
        assert.ok(err.diagnostic, `Expected attached diagnostic for ${c.code}`)
        assert.equal(err.diagnostic.code, c.code)
        assert.equal(err.diagnostic.stage, 'lexer')
        assert.equal(err.diagnostic.severity, 'error')
        assert.equal(err.diagnostic.message, err.message)
        assert.ok(typeof err.diagnostic.message === 'string' && err.diagnostic.message.length > 0)
        assert.deepEqual(err.diagnostic.location, c.location)
        assert.deepEqual(err.diagnostic.span, c.span)
        return true
      }
    )
  }
})

test('DSL parser attaches structured diagnostic payload with code, location, and span', { skip }, () => {
  const cases = [
    {
      src: 'search synth\nrender o0',
      code: 'P001',
      location: { line: 2, column: 8 }
    },
    {
      src: 'search synth\nrender(o0',
      code: 'P002',
      location: { line: 2, column: 10 }
    },
    {
      src: 'search synth\nlet = 1',
      code: 'P001',
      location: { line: 2, column: 5 }
    },
    {
      src: 'search synth\nlet x 1',
      code: 'P001',
      location: { line: 2, column: 7 }
    },
    {
      src: 'search synth\nif(true) return 1',
      code: 'P001',
      location: { line: 2, column: 10 }
    },
    {
      src: 'search synth\nrender(o0) xyz',
      code: 'P001',
      location: { line: 2, column: 12 }
    },
    {
      src: 'search synth\nfoo(1',
      code: 'P002',
      location: { line: 2, column: 6 }
    },
    {
      src: 'search synth\nfoo().write3d(tex3d0 geo0)',
      code: 'P001',
      location: { line: 2, column: 22 }
    },
    {
      src: '// 😀\r\nsearch synth\r\n\trender(o0',
      code: 'P002',
      location: { line: 3, column: 11 }
    },
    {
      src: 'search synth\nlet x = "😀"; render o0',
      code: 'P001',
      location: { line: 2, column: 22 }
    }
  ]

  for (const c of cases) {
    assert.throws(
      () => eng.core.compile(c.src),
      (err) => {
        assert.ok(err instanceof SyntaxError, `Expected SyntaxError for ${c.code}`)
        assert.ok(err.diagnostic, `Expected attached diagnostic for ${c.code}`)
        assert.equal(err.diagnostic.code, c.code)
        assert.equal(err.diagnostic.stage, 'parser')
        assert.equal(err.diagnostic.severity, 'error')
        assert.equal(err.diagnostic.message, err.message)
        assert.ok(typeof err.diagnostic.message === 'string' && err.diagnostic.message.length > 0)
        assert.deepEqual(err.diagnostic.location, c.location)
        assert.deepEqual(err.diagnostic.span, sourcePosition(c.src, c.location.line, c.location.column))
        return true
      }
    )
  }
})

test('parser expectation diagnostics represent unavailable caller-token coordinates explicitly', { skip }, () => {
  const { lex, parse } = eng.core

  for (const coordinates of [{}, { line: 1 }, { line: 0, col: 1 }, { line: 1, col: NaN }]) {
    const tokens = lex('search synth\nrender o0').map((token) => {
      if (token.type !== 'OUTPUT_REF') return token
      return { type: token.type, lexeme: token.lexeme, ...coordinates }
    })
    assert.throws(
      () => parse(tokens),
      (err) => {
        assert.equal(err.message, `Expect '(' at line ${coordinates.line} col ${coordinates.col}`)
        assert.deepEqual(err.diagnostic, {
          code: 'P001',
          stage: 'parser',
          severity: 'error',
          message: err.message,
          location: null,
          span: null
        })
        return true
      }
    )
  }
})

test('renderLandscape3d filtering define choices compile with expected defines', { skip }, () => {
  const defaultProgram =
    'search synth, synth3d, render\nheightmap3d(heightTex: read(o1), tex: read(o2)).renderLandscape3d().write(o0)\nrender(o0)'
  const isoProgram =
    'search synth, synth3d, render\nheightmap3d(heightTex: read(o1), tex: read(o2)).renderLandscape3d(filtering: isosurface).write(o0)\nrender(o0)'
  const voxelProgram =
    'search synth, synth3d, render\nheightmap3d(heightTex: read(o1), tex: read(o2)).renderLandscape3d(filtering: voxel).write(o0)\nrender(o0)'

  const defaultGraph = eng.compileGraph(defaultProgram)
  const defaultPass = defaultGraph.passes.find((p) => p.effectFunc === 'renderLandscape3d')
  assert.ok(defaultPass, 'renderLandscape3d pass found')
  assert.equal(defaultGraph.programs[defaultPass.program].defines.FILTERING, 1)

  const isoGraph = eng.compileGraph(isoProgram)
  const isoPass = isoGraph.passes.find((p) => p.effectFunc === 'renderLandscape3d')
  assert.ok(isoPass, 'renderLandscape3d pass found')
  assert.equal(isoGraph.programs[isoPass.program].defines.FILTERING, 0)

  const voxelGraph = eng.compileGraph(voxelProgram)
  const voxelPass = voxelGraph.passes.find((p) => p.effectFunc === 'renderLandscape3d')
  assert.ok(voxelPass, 'renderLandscape3d pass found')
  assert.equal(voxelGraph.programs[voxelPass.program].defines.FILTERING, 1)
})

test('DSL parser attaches structured diagnostic payload for automation arguments (P003)', { skip }, () => {
  const automationFailures = [
    ['osc(type: oscKind.sine, bogus: 1)', "osc() unknown parameter 'bogus'", '. Valid: type, min, max, speed, offset, seed'],
    ['midi(1, 2, 3, 4, 5, 6)', 'midi() name, id, cc, nrpn, zone and members are keyword-only'],
    ['midi(bogus: 1)', "midi() unknown parameter 'bogus'", '. Valid: channel, mode, min, max, sensitivity, name, id, cc, nrpn, zone, members'],
    ['midi(1, 2, 3, 4, 5, channel: 1)', 'midi() has an excess positional argument'],
    ['midi()', "midi() requires 'channel' or 'zone' argument"],
    ['midi(1, zone: 1)', "midi() 'channel' and 'zone' are mutually exclusive"],
    ['midi(1, members: 2)', "midi() 'members' requires 'zone'"],
    ['midi(1, id: "port")', "midi() 'id' requires readable 'name'"],
    ['midi(1, name: 1)', "midi() 'name' requires a quoted string"],
    ['midi(1, name: "")', "midi() 'name' must not be empty"],
    ['midi(1, name: "port", id: 1)', "midi() 'id' requires a quoted string"],
    ['midi(1, name: "port", id: "")', "midi() 'id' must not be empty"],
    ['audio(1, 2, 3, 4)', 'audio() channel, name and id are keyword-only'],
    ['audio(bogus: 1)', "audio() unknown parameter 'bogus'", '. Valid: band, min, max, channel, name, id'],
    ['audio(1, 2, 3, band: 1)', 'audio() has an excess positional argument'],
    ['audio()', "audio() requires 'band' argument"],
    ['audio(1, id: "device")', "audio() 'id' requires readable 'name'"],
    ['audio(1, name: "device")', "audio() selected device requires both 'name' and 'channel'"],
    ['audio(1, channel: 1, name: 1)', "audio() 'name' requires a quoted string"],
    ['audio(1, channel: 1, name: "")', "audio() 'name' must not be empty"],
    ['audio(1, channel: 1, name: "device", id: 1)', "audio() 'id' requires a quoted string"],
    ['audio(1, channel: 1, name: "device", id: "")', "audio() 'id' must not be empty"]
  ]

  for (const [invocation, prefix, suffix = ''] of automationFailures) {
    const source = `search synth\nlet x = ${invocation}`
    const message = `${prefix} at line 2 col 9${suffix}`
    assert.throws(
      () => eng.core.compile(source),
      (err) => {
        assert.ok(err instanceof SyntaxError, `Expected SyntaxError for ${invocation}`)
        assert.equal(err.message, message)
        const expected = {
          code: 'P003',
          stage: 'parser',
          severity: 'error',
          message,
          location: { line: 2, column: 9 },
          span: sourcePosition(source, 2, 9)
        }
        assert.deepEqual(err.diagnostic, expected)
        return true
      }
    )
  }
})

test('parser automation diagnostics locate invocation names after CRLF, tabs, and UTF-16 text', { skip }, () => {
  const source = 'search synth\r\n\tlet x = "😀"; let y = midi()'
  assert.throws(
    () => eng.core.compile(source),
    (err) => {
      assert.equal(err.message, "midi() requires 'channel' or 'zone' argument at line 2 col 24")
      assert.deepEqual(err.diagnostic, {
        code: 'P003',
        stage: 'parser',
        severity: 'error',
        message: err.message,
        location: { line: 2, column: 24 },
        span: sourcePosition(source, 2, 24)
      })
      return true
    }
  )
})

test('parser automation diagnostics preserve unavailable caller-token coordinates', { skip }, () => {
  const { lex, parse } = eng.core
  for (const invocation of ['osc(type: 1, bogus: 1)', 'midi()', 'audio()']) {
    for (const coordinates of [{}, { line: 1 }, { line: 0, col: 1 }, { line: 1, col: NaN }]) {
      const tokens = lex(`search synth\nlet x = ${invocation}`).map((token) => {
        if (!['osc', 'midi', 'audio'].includes(token.lexeme)) return token
        return { type: token.type, lexeme: token.lexeme, ...coordinates }
      })
      assert.throws(
        () => parse(tokens),
        (err) => {
          assert.ok(err instanceof SyntaxError)
          assert.ok(err.message.includes(`at line ${coordinates.line} col ${coordinates.col}`))
          assert.deepEqual(err.diagnostic, {
            code: 'P003',
            stage: 'parser',
            severity: 'error',
            message: err.message,
            location: null,
            span: null
          })
          return true
        }
      )
    }
  }
})

test('DSL parser attaches structured diagnostic payload for search directives (P004)', { skip }, () => {
  const missingSearchMessage = "Missing required 'search' directive. Every program must start with 'search <namespace>, ...' to specify namespace search order."
  const searchFailures = [
    ['empty program', '', missingSearchMessage, 1, 1],
    ['missing directive after statements', 'let x = 1', missingSearchMessage, 1, 10],
    ['duplicate directive', 'search synth search filter', 'Only one search directive is allowed per program at line 1 col 14', 1, 14],
    ['invalid namespace', 'search bogus', "Invalid namespace 'bogus' at line 1 col 8. Valid namespaces: io, classicNoisedeck, synth, mixer, filter, render, points, synth3d, filter3d, vj, tiles, user", 1, 8],
    ['missing first namespace', 'search', 'Expected namespace identifier after search at line 1 col 7', 1, 7],
    ['missing additional namespace', 'search synth,', 'Expected namespace identifier after comma at line 1 col 14', 1, 14],
    ['misplaced directive', 'let x = 1; search synth', "'search' directive must appear before other statements at line 1 col 12", 1, 12],
    ['nested directive', 'search synth\nif(true) { search filter }', "'search' directive is only allowed at the start of the program at line 2 col 12", 2, 12],
    ['CRLF and tab', '// 😀\r\n\tsearch 1', 'Expected namespace identifier after search at line 2 col 9', 2, 9],
    ['UTF-16 column', 'search synth\nlet x = "😀"; search filter', "'search' directive must appear before other statements at line 2 col 15", 2, 15]
  ]

  for (const [, source, message, line, column] of searchFailures) {
    assert.throws(
      () => eng.core.compile(source),
      (err) => {
        assert.ok(err instanceof SyntaxError)
        assert.equal(err.message, message)
        const expected = {
          code: 'P004',
          stage: 'parser',
          severity: 'error',
          message,
          location: { line, column },
          span: sourcePosition(source, line, column)
        }
        assert.deepEqual(err.diagnostic, expected)
        return true
      }
    )
  }
})

test('parser search diagnostics preserve unavailable caller-token coordinates', { skip }, () => {
  const { lex, parse } = eng.core
  const searchFailures = [
    ['empty program', ''],
    ['invalid namespace', 'search bogus'],
    ['misplaced directive', 'let x = 1; search synth']
  ]
  for (const [, source] of searchFailures) {
    for (const coordinates of [{}, { line: 1 }, { line: 0, col: 1 }, { line: 1, col: NaN }]) {
      const tokens = lex(source).map(({ type, lexeme }) => ({ type, lexeme, ...coordinates }))
      assert.throws(
        () => parse(tokens),
        (err) => {
          assert.ok(err instanceof SyntaxError)
          assert.deepEqual(err.diagnostic, {
            code: 'P004',
            stage: 'parser',
            severity: 'error',
            message: err.message,
            location: null,
            span: null
          })
          return true
        }
      )
    }
  }
})

test('Pipeline delegates shouldDeferRender to active sinks', { skip }, () => {
  const backend = { textures: new Map(), destroy () {} }
  const graph = { passes: [], textures: new Map() }
  const pipeline = new eng.Pipeline(graph, backend)
  assert.equal(pipeline.shouldDeferRender(), false)

  let defer = false
  const sink = {
    configure () {},
    submit () { return true },
    close () {},
    deferRender () { return defer }
  }
  const removeSink = pipeline.addSink(sink)
  assert.equal(pipeline.shouldDeferRender(), false)

  defer = true
  assert.equal(pipeline.shouldDeferRender(), true)

  removeSink()
  assert.equal(pipeline.shouldDeferRender(), false)

  pipeline.addSink(sink)
  pipeline.dispose()
  assert.equal(pipeline.shouldDeferRender(), false)
})

test('Pipeline shouldDeferRender isolates throwing sinks and reports error', { skip }, () => {
  const backend = { textures: new Map(), destroy () {} }
  const graph = { passes: [], textures: new Map() }
  const pipeline = new eng.Pipeline(graph, backend)
  let reported = null
  pipeline.sinkManager._onError = (err, sink) => { reported = [err.message, sink] }

  const throwingSink = {
    configure () {},
    submit () { return true },
    close () {},
    deferRender () { throw new Error('backlog probe failed') }
  }
  pipeline.addSink(throwingSink)

  assert.equal(pipeline.shouldDeferRender(), false)
  assert.deepEqual(reported, ['backlog probe failed', throwingSink])
  assert.equal(pipeline.sinkManager.stats.get(throwingSink).failed, 1)
})

// Ports upstream shaders/tests/test_pipeline.js (engine commit db2173e3): the pipeline gives
// its SinkManager a reporter that passes each isolated sink failure to that sink's optional
// onError(error). Sinks without onError, and sinks that do not throw, see the same calls,
// order and counters; a throwing onError stays isolated from rendering and the other sinks.
test('Pipeline passes a sink its own isolated configure, deferRender and submit errors', { skip }, () => {
  const backend = {
    textures: new Map(),
    createTexture (id, spec) { this.textures.set(id, { ...spec }) },
    destroyTexture (id) { this.textures.delete(id) },
    destroy () {},
    beginFrame () {},
    endFrame () {}
  }
  const graph = { passes: [], textures: new Map(), renderSurface: 'o0' }
  const pipeline = new eng.Pipeline(graph, backend)
  pipeline.width = 320
  pipeline.height = 240
  pipeline.createSurfaces()

  const configureError = new Error('configure failed')
  const deferError = new Error('defer probe failed')
  const submitError = new Error('submit failed')
  const reported = []
  let failing = false
  const failed = {
    configure () { if (failing) throw configureError },
    deferRender () { if (failing) throw deferError; return false },
    submit () { if (failing) throw submitError; return true },
    close () {},
    onError (error) { reported.push(['failed', error]) }
  }
  // A sink without onError fails exactly as before: counted and isolated.
  const silent = {
    configure () { if (failing) throw new Error('silent configure failed') },
    submit () { if (failing) throw new Error('silent submit failed'); return true },
    close () {}
  }
  // A sink whose reporter throws does not stop the resize or the frame.
  let reporterCalls = 0
  const throwingReporter = {
    configure () { if (failing) throw new Error('configure failed again') },
    submit () { return true },
    close () {},
    onError () {
      reporterCalls++
      throw new Error('reporter failed')
    }
  }
  // A sink that does not fail sees the same calls as before and no report.
  const healthyCalls = []
  const healthy = {
    configure (descriptor) { healthyCalls.push(['configure', descriptor.width, descriptor.height]) },
    deferRender () { healthyCalls.push(['deferRender']); return false },
    submit (textureId, timestamp) { healthyCalls.push(['submit', timestamp]); return true },
    close () {},
    onError (error) { reported.push(['healthy', error]) }
  }
  pipeline.addSink(failed)
  pipeline.addSink(silent)
  pipeline.addSink(throwingReporter)
  pipeline.addSink(healthy)
  healthyCalls.length = 0
  failing = true

  pipeline.resize(640, 480)
  const deferred = pipeline.shouldDeferRender()
  pipeline.render(0, 7)

  assert.equal(deferred, false, 'a throwing deferRender must not defer the frame')
  assert.deepEqual(
    reported.map(([sink, error]) => [sink, error.message]),
    [['failed', 'configure failed'], ['failed', 'defer probe failed'], ['failed', 'submit failed']],
    'each error must reach only the sink that threw it'
  )
  assert.equal(reporterCalls, 1, 'the throwing reporter receives its configure error once')
  assert.deepEqual(healthyCalls, [['configure', 640, 480], ['deferRender'], ['submit', 7]],
    'a sink that does not fail sees the same calls')
  const counters = [
    [failed, { accepted: 0, dropped: 0, failed: 3 }],
    [silent, { accepted: 0, dropped: 0, failed: 2 }],
    [throwingReporter, { accepted: 1, dropped: 0, failed: 1 }],
    [healthy, { accepted: 1, dropped: 0, failed: 0 }]
  ]
  for (const [sink, counts] of counters) {
    assert.deepEqual(pipeline.sinkManager.stats.get(sink), counts)
  }
  const resizedTexture = backend.textures.get('global_o0_read')
  assert.ok(resizedTexture, 'resize allocated the read surface')
  assert.deepEqual([resizedTexture.width, resizedTexture.height], [640, 480],
    'resize completed after reported sink errors')
})

test('DSL parser attaches structured diagnostic payload for output operations (P005)', { skip }, () => {
  const outputFailures = [
    ['invalid render target', 'search synth\nrender(1)', 'Expected output reference in render()', 2, 8],
    ['render target at EOF', 'search synth\nrender(', 'Expected output reference in render()', 2, 8],
    ['write in expression', 'search synth\nlet x = diagProbe().write(o0)', "'.write()' is only allowed in statement context at line 2 col 21", 2, 21],
    ['write3d in expression', 'search synth\nlet x = diagProbe().write3d(vol0, geo0)', "'.write()' is only allowed in statement context at line 2 col 21", 2, 21],
    ['missing write surface', 'search synth\ndiagProbe().write()', 'write() requires an explicit surface reference (e.g., o0, o1, xyz0, vel0, rgba0, mesh0, none) at line 2 col 19', 2, 19],
    ['write surface at EOF', 'search synth\ndiagProbe().write(', 'write() requires an explicit surface reference (e.g., o0, o1, xyz0, vel0, rgba0, mesh0, none) at line 2 col 19', 2, 19],
    ['invalid write surface', 'search synth\ndiagProbe().write(1)', 'write() requires an explicit surface reference (e.g., o0, o1, xyz0, vel0, rgba0, mesh0, none) at line 2 col 19', 2, 19],
    ['invalid write3d texture', 'search synth\ndiagProbe().write3d(1, geo0)', 'Expected tex3d reference in write3d() at line 2 col 21', 2, 21],
    ['write3d texture at EOF', 'search synth\ndiagProbe().write3d(', 'Expected tex3d reference in write3d() at line 2 col 21', 2, 21],
    ['invalid write3d geometry', 'search synth\ndiagProbe().write3d(vol0, 1)', 'Expected geo reference in write3d() at line 2 col 27', 2, 27],
    ['write3d geometry at EOF', 'search synth\ndiagProbe().write3d(vol0,', 'Expected geo reference in write3d() at line 2 col 26', 2, 26],
    ['CRLF and tab render target', '// 😀\r\nsearch synth\r\n\trender("😀")', 'Expected output reference in render()', 3, 9],
    ['UTF-16 render target column', 'search synth\nlet x = "😀"; render(none)', 'Expected output reference in render()', 2, 22]
  ]

  const { lex, parse, compile } = eng.core
  for (const [, source, message, line, column] of outputFailures) {
    for (const entryPoint of [(src) => parse(lex(src)), compile]) {
      assert.throws(
        () => entryPoint(source),
        (err) => {
          assert.ok(err instanceof SyntaxError)
          assert.equal(err.message, message)
          const expected = {
            code: 'P005',
            stage: 'parser',
            severity: 'error',
            message,
            location: { line, column },
            span: sourcePosition(source, line, column)
          }
          assert.deepEqual(err.diagnostic, expected)
          return true
        }
      )
    }
  }
})

test('parser output diagnostics represent unavailable caller-token coordinates', { skip }, () => {
  const outputFailures = [
    ['invalid render target', 'search synth\nrender(1)'],
    ['render target at EOF', 'search synth\nrender('],
    ['write in expression', 'search synth\nlet x = diagProbe().write(o0)'],
    ['write3d in expression', 'search synth\nlet x = diagProbe().write3d(vol0, geo0)'],
    ['missing write surface', 'search synth\ndiagProbe().write()'],
    ['write surface at EOF', 'search synth\ndiagProbe().write('],
    ['invalid write surface', 'search synth\ndiagProbe().write(1)'],
    ['invalid write3d texture', 'search synth\ndiagProbe().write3d(1, geo0)'],
    ['write3d texture at EOF', 'search synth\ndiagProbe().write3d('],
    ['invalid write3d geometry', 'search synth\ndiagProbe().write3d(vol0, 1)'],
    ['write3d geometry at EOF', 'search synth\ndiagProbe().write3d(vol0,'],
    ['CRLF and tab render target', '// 😀\r\nsearch synth\r\n\trender("😀")'],
    ['UTF-16 render target column', 'search synth\nlet x = "😀"; render(none)']
  ]

  const { lex, parse } = eng.core
  for (const [, source] of outputFailures) {
    for (const coordinates of [{}, { line: 1 }, { line: 0, col: 1 }, { line: 1, col: NaN }]) {
      const tokens = lex(source).map(({ type, lexeme }) => ({ type, lexeme, ...coordinates }))
      assert.throws(
        () => parse(tokens),
        (err) => {
          assert.ok(err instanceof SyntaxError)
          assert.deepEqual(err.diagnostic, {
            code: 'P005',
            stage: 'parser',
            severity: 'error',
            message: err.message,
            location: null,
            span: null
          })
          return true
        }
      )
    }
  }
})

test('output syntax preserves shared expectation diagnostic precedence', { skip }, () => {
  const cases = [
    ['search synth\nrender o0', 'P001', "Expect '(' at line 2 col 8"],
    ['search synth\nrender(o0', 'P002', "Expect ')' at line 2 col 10"],
    ['search synth\nrender(o0) render(o1)', 'P001', 'Expected end of input at line 2 col 12'],
    ['search synth\ndiagProbe().write(o0', 'P002', "Expect ')' at line 2 col 21"],
    ['search synth\ndiagProbe().write3d(vol0 geo0)', 'P001', "Expect ',' between tex3d and geo in write3d() at line 2 col 26"]
  ]

  const { lex, parse, compile } = eng.core
  for (const [source, code, message] of cases) {
    for (const entryPoint of [(src) => parse(lex(src)), compile]) {
      assert.throws(
        () => entryPoint(source),
        (err) => {
          assert.equal(err.message, message)
          assert.equal(err.diagnostic?.code, code)
          return true
        }
      )
    }
  }
})

test('DSL parser attaches structured diagnostic payload for subchain operations (P006)', { skip }, () => {
  const subchainFailures = [
    ['non-string argument', 'search synth\nread(o0).subchain(name: 1) { .diagProbe() }', 'Expected string value for subchain name at line 2 col 25', 2, 25],
    ['argument at EOF', 'search synth\nread(o0).subchain(name:', 'Expected string value for subchain name at line 2 col 24', 2, 24],
    ['missing body dot', 'search synth\nread(o0).subchain() { diagProbe() }', "Expected '.' before chain element in subchain body at line 2 col 23", 2, 23],
    ['body at EOF', 'search synth\nread(o0).subchain() {', "Expected '.' before chain element in subchain body at line 2 col 22", 2, 22],
    ['empty body', 'search synth\nread(o0).subchain() {}', 'Subchain body cannot be empty at line 2 col 10', 2, 10],
    ['comment-only body', 'search synth\nread(o0).subchain() { /* empty */ }', 'Subchain body cannot be empty at line 2 col 10', 2, 10],
    ['CRLF tab and UTF-16 argument', '// 😀\r\nsearch synth\r\n\tread(o0).subchain(name: "😀", id: 1) { .diagProbe() }', 'Expected string value for subchain id at line 3 col 36', 3, 36],
    ['missing dot after comment', 'search synth\nread(o0).subchain() { /* 😀 */ missing() }', "Expected '.' before chain element in subchain body at line 2 col 32", 2, 32],
    ['unclosed nonempty body', 'search synth\nread(o0).subchain() { .diagProbe()', "Expected '.' before chain element in subchain body at line 2 col 35", 2, 35]
  ]

  const { lex, parse, compile } = eng.core
  for (const [, source, message, line, column] of subchainFailures) {
    for (const entryPoint of [(src) => parse(lex(src)), compile]) {
      assert.throws(
        () => entryPoint(source),
        (err) => {
          assert.ok(err instanceof SyntaxError)
          assert.equal(err.message, message)
          const expected = {
            code: 'P006',
            stage: 'parser',
            severity: 'error',
            message,
            location: { line, column },
            span: sourcePosition(source, line, column)
          }
          assert.deepEqual(err.diagnostic, expected)
          return true
        }
      )
    }
  }
})

test('parser subchain diagnostics represent unavailable caller-token coordinates', { skip }, () => {
  const subchainFailures = [
    ['non-string argument', 'search synth\nread(o0).subchain(name: 1) { .diagProbe() }'],
    ['argument at EOF', 'search synth\nread(o0).subchain(name:'],
    ['missing body dot', 'search synth\nread(o0).subchain() { diagProbe() }'],
    ['body at EOF', 'search synth\nread(o0).subchain() {'],
    ['empty body', 'search synth\nread(o0).subchain() {}'],
    ['comment-only body', 'search synth\nread(o0).subchain() { /* empty */ }'],
    ['CRLF tab and UTF-16 argument', '// 😀\r\nsearch synth\r\n\tread(o0).subchain(name: "😀", id: 1) { .diagProbe() }'],
    ['missing dot after comment', 'search synth\nread(o0).subchain() { /* 😀 */ missing() }'],
    ['unclosed nonempty body', 'search synth\nread(o0).subchain() { .diagProbe()']
  ]

  const { lex, parse } = eng.core
  for (const [, source] of subchainFailures) {
    for (const coordinates of [{}, { line: 1 }, { line: 0, col: 1 }, { line: 1, col: NaN }]) {
      const tokens = lex(source).map(({ type, lexeme }) => ({ type, lexeme, ...coordinates }))
      assert.throws(
        () => parse(tokens),
        (err) => {
          assert.ok(err instanceof SyntaxError)
          assert.deepEqual(err.diagnostic, {
            code: 'P006',
            stage: 'parser',
            severity: 'error',
            message: err.message,
            location: null,
            span: null
          })
          return true
        }
      )
    }
  }
})

test('subchain syntax preserves shared expectation diagnostic precedence', { skip }, () => {
  const cases = [
    ['search synth\nread(o0).subchain(1) {}', 'P002', "Expect ')' after subchain arguments at line 2 col 19"],
    ['search synth\nread(o0).subchain() { . }', 'P001', 'Expected identifier at line 2 col 25']
  ]

  const { lex, parse, compile } = eng.core
  for (const [source, code, message] of cases) {
    for (const entryPoint of [(src) => parse(lex(src)), compile]) {
      assert.throws(
        () => entryPoint(source),
        (err) => {
          assert.equal(err.message, message)
          assert.equal(err.diagnostic?.code, code)
          return true
        }
      )
    }
  }
})

test('valid subchains preserve permissive arguments, defaults, and compiled op expansion', { skip }, () => {
  const { lex, parse, compile } = eng.core
  for (const [args, name, id, expectDiagnostics] of [
    ['', null, null, false],
    ['"positional"', 'positional', null, false],
    ['name: "named", id: "s"', 'named', 's', false],
    ['foo: "x" name: "a" name: "b" id: "s"', 'b', 's', true]
  ]) {
    const source = `search filter\nread(o0).subchain(${args}) { .invert() }.write(o1)`
    const ast = parse(lex(source))
    assert.deepEqual(ast.plans[0].chain[1], {
      type: 'Subchain',
      name,
      id,
      body: [{ type: 'Call', name: 'invert', args: [], loc: { line: 2, col: 24 + args.length } }],
      loc: { line: 2, col: 10 }
    })
    const result = compile(source)
    if (expectDiagnostics) {
      assert.deepEqual(result.diagnostics.map(d => d.code), ['P008', 'P010', 'P010', 'P009', 'P010'])
    } else {
      assert.deepEqual(result.diagnostics, [])
    }
    assert.deepEqual(result.plans[0].chain, [
      { op: '_read', args: { tex: { kind: 'output', name: 'o0' } }, from: null, temp: 0, builtin: true },
      { op: '_subchain_begin', args: { name, id }, from: 0, temp: 1, builtin: true },
      { op: 'filter.invert', args: { mode: 0 }, from: 1, temp: 2, occurrence: 'invert_1', keyName: 'invert_1' },
      { op: '_subchain_end', args: { name, id }, from: 2, temp: 3, builtin: true },
      { op: '_write', args: { tex: { kind: 'output', name: 'o1' } }, from: 3, temp: 4, builtin: true }
    ])
  }
})

test('DSL parser attaches structured diagnostic payload for call forms (P007)', { skip }, () => {
  const callFormFailures = [
    ['from named arguments', 'search synth\nlet x = from(a: 1, b: 2)', "'from' does not support named arguments at line 2 col 9", 2, 9],
    ['from missing second argument', 'search synth\nlet x = from(synth)', "'from' requires exactly two arguments (namespace, call) at line 2 col 9", 2, 9],
    ['from namespace not an identifier', 'search synth\nlet x = from(1, probe())', "'from' namespace argument must be an identifier at line 2 col 9", 2, 9],
    ['from second argument not a call', 'search synth\nlet x = from(synth, 1)', "'from' second argument must be a call expression at line 2 col 9", 2, 9],
    ['inline namespace', 'search synth\nnd.noise()', "Inline namespace syntax 'nd.noise()' is not allowed. Use 'search nd' at the start of the program instead, at line 2 col 1", 2, 1],
    ['positional then keyword', 'search synth\nfoo(1, x: 2)', 'Cannot mix positional and keyword arguments at line 2 col 8', 2, 8],
    ['keyword then positional', 'search synth\nfoo(x: 1, 2)', 'Cannot mix positional and keyword arguments at line 2 col 11', 2, 11],
    ['CRLF tab and UTF-16', '// 😀\r\nsearch synth\r\n\tfoo(1, x: 2)', 'Cannot mix positional and keyword arguments at line 3 col 9', 3, 9],
    ['UTF-16 inline namespace column', 'search synth\nlet x = "😀"; nd.noise()', "Inline namespace syntax 'nd.noise()' is not allowed. Use 'search nd' at the start of the program instead, at line 2 col 15", 2, 15]
  ]

  const { lex, parse, compile } = eng.core
  for (const [, source, message, line, column] of callFormFailures) {
    for (const entryPoint of [(src) => parse(lex(src)), compile]) {
      assert.throws(
        () => entryPoint(source),
        (err) => {
          assert.ok(err instanceof SyntaxError)
          assert.equal(err.message, message)
          const expected = {
            code: 'P007',
            stage: 'parser',
            severity: 'error',
            message,
            location: { line, column },
            span: sourcePosition(source, line, column)
          }
          assert.deepEqual(err.diagnostic, expected)
          return true
        }
      )
    }
  }
})

test('parser call form diagnostics preserve unavailable caller-token coordinates', { skip }, () => {
  const callFormFailures = [
    ['from named arguments', 'search synth\nlet x = from(a: 1, b: 2)'],
    ['from missing second argument', 'search synth\nlet x = from(synth)'],
    ['from namespace not an identifier', 'search synth\nlet x = from(1, probe())'],
    ['from second argument not a call', 'search synth\nlet x = from(synth, 1)'],
    ['inline namespace', 'search synth\nnd.noise()'],
    ['positional then keyword', 'search synth\nfoo(1, x: 2)'],
    ['keyword then positional', 'search synth\nfoo(x: 1, 2)'],
    ['CRLF tab and UTF-16', '// 😀\r\nsearch synth\r\n\tfoo(1, x: 2)'],
    ['UTF-16 inline namespace column', 'search synth\nlet x = "😀"; nd.noise()']
  ]

  const { lex, parse } = eng.core
  for (const [, source] of callFormFailures) {
    for (const coordinates of [{}, { line: 1 }, { line: 0, col: 1 }, { line: 1, col: NaN }]) {
      const tokens = lex(source).map(({ type, lexeme }) => ({ type, lexeme, ...coordinates }))
      assert.throws(
        () => parse(tokens),
        (err) => {
          assert.ok(err instanceof SyntaxError)
          assert.deepEqual(err.diagnostic, {
            code: 'P007',
            stage: 'parser',
            severity: 'error',
            message: err.message,
            location: null,
            span: null
          })
          return true
        }
      )
    }
  }
})

test('parser remaining expectation diagnostics and number coercion diagnostics (P001)', { skip }, () => {
  const remainingExpectFailures = [
    ['expected expression in assignment', 'search synth\nlet x = ;', "Expected expression after '=' at line 2 col 9", 2, 9],
    ['expected expression in keyword argument', 'search synth\nfoo(a: )', "Expected expression after '=' at line 2 col 8", 2, 8],
    ['expected closing bracket', 'search synth\nlet x = [1 2]', "Expected ']' at line 2 col 12", 2, 12],
    ['expected identifier after dot', 'search synth\nlet x = foo.+', "Expected identifier after '.' at line 2 col 13", 2, 13],
    ['unexpected primary token', 'search synth\nfoo(; 1)', 'Unexpected token SEMICOLON at line 2 col 5', 2, 5],
    ['UTF-16 column', 'search synth\nlet x = "😀"; let y = [1 2]', "Expected ']' at line 2 col 26", 2, 26]
  ]

  const { lex, parse, compile } = eng.core
  for (const [, source, message, line, column] of remainingExpectFailures) {
    for (const entryPoint of [(src) => parse(lex(src)), compile]) {
      assert.throws(
        () => entryPoint(source),
        (err) => {
          assert.ok(err instanceof SyntaxError)
          assert.equal(err.message, message)
          const expected = {
            code: 'P001',
            stage: 'parser',
            severity: 'error',
            message,
            location: { line, column },
            span: sourcePosition(source, line, column)
          }
          assert.deepEqual(err.diagnostic, expected)
          return true
        }
      )
    }
  }

  const coercionFailures = [
    ['array addition without drift', 'search synth\nlet y = [1] + 1', 2, 9],
    ['array multiplication without drift', 'search synth\nlet y = 1 * [1]', 2, 13],
    ['array unary minus without drift', 'search synth\nlet y = -[1]', 2, 10],
    ['array addition after multiline function', 'search synth\nlet f = () => (1\n + 2); let y = [1] + 1', 3, 16],
    ['array multiplication after multiline function', 'search synth\nlet f = () => (1\n + 2); let y = 1 * [1]', 3, 20],
    ['array unary minus after multiline function', 'search synth\nlet f = () => (1\n + 2); let y = -[1]', 3, 17]
  ]

  for (const [, source, line, column] of coercionFailures) {
    for (const entryPoint of [(src) => parse(lex(src)), compile]) {
      assert.throws(
        () => entryPoint(source),
        (err) => {
          assert.ok(err instanceof SyntaxError)
          assert.equal(err.message, 'Expected number')
          const expected = {
            code: 'P001',
            stage: 'parser',
            severity: 'error',
            message: 'Expected number',
            location: { line, column },
            span: sourcePosition(source, line, column)
          }
          assert.deepEqual(err.diagnostic, expected)
          return true
        }
      )
    }
  }
})

test('number coercion diagnostics retain call locations and unavailable surface locations', { skip }, () => {
  const { compile } = eng.core
  for (const [source, location] of [['search synth\nlet x = 1 + o0', null], ['search synth\nlet x = noise() + 1', { line: 2, column: 9 }]]) {
    assert.throws(
      () => compile(source),
      (err) => {
        assert.ok(err instanceof SyntaxError)
        assert.equal(err.message, 'Expected number')
        assert.deepEqual(err.diagnostic, {
          code: 'P001',
          stage: 'parser',
          severity: 'error',
          message: 'Expected number',
          location,
          span: null
        })
        return true
      }
    )
  }
})

test('array literal ASTs keep their public shape with private source provenance', { skip }, () => {
  const { lex, parse } = eng.core
  const source = 'search synth\nlet y = [1, 2]'
  const array = parse(lex(source)).vars[0].expr
  assert.deepEqual(array, {
    type: 'ArrayLiteral',
    elements: [{ type: 'Number', value: 1, loc: { line: 2, col: 10 } }, { type: 'Number', value: 2, loc: { line: 2, col: 13 } }],
    loc: { line: 2, col: 9 }
  })
  assert.deepEqual(JSON.parse(JSON.stringify(array)), {
    type: 'ArrayLiteral',
    elements: [{ type: 'Number', value: 1, loc: { line: 2, col: 10 } }, { type: 'Number', value: 2, loc: { line: 2, col: 13 } }],
    loc: { line: 2, col: 9 }
  })
  assert.deepEqual(Object.getOwnPropertyDescriptor(array, 'position'), {
    value: { line: 2, column: 9, start: 21, end: 22 },
    writable: false,
    enumerable: false,
    configurable: false
  })
})

test('successful tokens retain their public shape with non-enumerable positions', { skip }, () => {
  const { lex, parse } = eng.core
  const tokens = lex('/*x*/\nfoo.o99 "😀"')
  assert.deepEqual(tokens, [
    { type: 'COMMENT', lexeme: '/*x*/', line: 1, col: 1 },
    { type: 'IDENT', lexeme: 'foo', line: 2, col: 1 },
    { type: 'DOT', lexeme: '.', line: 2, col: 4 },
    { type: 'OUTPUT_REF', lexeme: 'o99', line: 2, col: 5 },
    { type: 'STRING', lexeme: '😀', line: 2, col: 9 },
    { type: 'EOF', lexeme: '', line: 2, col: 13 }
  ])
  assert.deepEqual(JSON.parse(JSON.stringify(tokens)), tokens.map(({ type, lexeme, line, col }) => ({ type, lexeme, line, col })))
  const descriptor = Object.getOwnPropertyDescriptor(tokens[1], 'position')
  assert.equal(descriptor.enumerable, false)
  assert.deepEqual(descriptor.value, { line: 2, column: 1, start: 6, end: 9 })

  const unlocatedTokens = lex('search synth\nrender o0').map(({ type, lexeme }) => ({ type, lexeme, line: 2, col: 8 }))
  assert.throws(
    () => parse(unlocatedTokens),
    (err) => {
      assert.equal(err.message, "Expect '(' at line 2 col 8")
      assert.deepEqual(err.diagnostic, {
        code: 'P001',
        stage: 'parser',
        severity: 'error',
        message: err.message,
        location: { line: 2, column: 8 },
        span: null
      })
      return true
    }
  )
})

test('valid call forms retain from-override namespaces and mixed automation arguments', { skip }, () => {
  const { lex, parse } = eng.core
  const ast = parse(lex('search synth\nlet x = from(synth, probe())'))
  assert.deepEqual(ast.vars[0].expr, {
    type: 'Call',
    name: 'probe',
    args: [],
    loc: { line: 2, col: 21 },
    namespace: {
      name: 'synth',
      path: ['synth'],
      explicit: true,
      source: 'from',
      resolved: 'synth',
      searchOrder: ['synth'],
      fromOverride: true
    }
  })
  const mixed = parse(lex('search synth\nlet a = midi(1, channel: 2)'))
  assert.equal(mixed.vars[0].expr.channel.value, 2)
})

test('DSL parser attaches structured diagnostic payload for subchain arguments (P008, P009, P010)', { skip }, () => {
  const { compile } = eng.core

  // P008: unknown subchain argument key (warning)
  const unknownSource = 'search filter\nread(o0).subchain(unknownKey: "val", name: "ok") { .invert() }.write(o1)'
  const unknownResult = compile(unknownSource)
  const p008 = unknownResult.diagnostics.find(d => d.code === 'P008')
  assert.ok(p008)
  assert.equal(p008.severity, 'warning')
  assert.equal(p008.location.line, 2)
  assert.equal(p008.location.column, 19)
  assert.match(p008.message, /unknownKey/)
  // Unknown key discarded from AST projection
  assert.equal(unknownResult.plans[0].chain[1].args.name, 'ok')
  assert.equal(unknownResult.plans[0].chain[1].args.id, null)

  // P009: duplicate subchain argument key (warning, last value wins)
  const dupSource = 'search filter\nread(o0).subchain(name: "first", name: "second") { .invert() }.write(o1)'
  const dupResult = compile(dupSource)
  const p009 = dupResult.diagnostics.find(d => d.code === 'P009')
  assert.ok(p009)
  assert.equal(p009.severity, 'warning')
  assert.equal(p009.location.line, 2)
  assert.equal(p009.location.column, 34)
  assert.match(p009.message, /name/)
  assert.equal(dupResult.plans[0].chain[1].args.name, 'second')

  // P010: missing comma separator between keyword arguments (warning)
  const sepSource = 'search filter\nread(o0).subchain(name: "a" id: "b") { .invert() }.write(o1)'
  const sepResult = compile(sepSource)
  const p010 = sepResult.diagnostics.find(d => d.code === 'P010')
  assert.ok(p010)
  assert.equal(p010.severity, 'warning')
  assert.equal(p010.location.line, 2)
  assert.equal(p010.location.column, 29)
  assert.deepEqual(sepResult.plans[0].chain[1].args, { name: 'a', id: 'b' })

  // Strict mode: throws SyntaxError with diagnostic code
  assert.throws(
    () => compile(unknownSource, { subchainArguments: 'strict' }),
    (err) => {
      assert.ok(err instanceof SyntaxError)
      assert.equal(err.diagnostic?.code, 'P008')
      return true
    }
  )
  assert.throws(
    () => compile(dupSource, { subchainArguments: 'strict' }),
    (err) => {
      assert.ok(err instanceof SyntaxError)
      assert.equal(err.diagnostic?.code, 'P009')
      return true
    }
  )
  assert.throws(
    () => compile(sepSource, { subchainArguments: 'strict' }),
    (err) => {
      assert.ok(err instanceof SyntaxError)
      assert.equal(err.diagnostic?.code, 'P010')
      return true
    }
  )
})

test('compileGraph is deterministic across repeated compiles', { skip }, () => {
  const source = 'search synth, filter\nnoise(seed: 1, scaleX: 50, scaleY: 50)\n.blur(radiusX: 8, radiusY: 8)\n.write(o0)\nrender(o0)'
  const first = eng.compileGraph(source)
  assert.ok(first.passes.length >= 3, 'the chain compiles to several passes')
  assert.ok(Object.keys(first.programs).length >= 3, 'every pass resolves a program')
  assert.equal(first.renderSurface, 'o0')
  // Same source twice must produce an identical pass list and program set: no
  // shared mutable state (temp surface names, pass counters) leaking between runs.
  const second = eng.compileGraph(source)
  assert.deepEqual(second.passes, first.passes)
  assert.deepEqual(Object.keys(second.programs), Object.keys(first.programs))
})

test('a failed compile does not corrupt the next successful compile', { skip }, () => {
  const source = 'search synth, filter\nnoise(seed: 1, scaleX: 50, scaleY: 50)\n.blur(radiusX: 8, radiusY: 8)\n.write(o0)\nrender(o0)'
  const before = eng.compileGraph(source)
  // Semantic rejection: unknown argument. The engine reports it as a diagnostic
  // bag ({ code, diagnostics }) rather than an Error instance.
  assert.throws(
    () => eng.compileGraph('search synth\nsolid(bogusParam: 1).write(o0)\nrender(o0)'),
    (err) => {
      assert.equal(err.code, 'ERR_COMPILATION_FAILED')
      assert.ok(Array.isArray(err.diagnostics) && err.diagnostics.length >= 1, 'carries diagnostics')
      assert.equal(err.diagnostics[0].code, 'S001')
      assert.equal(err.diagnostics[0].severity, 'error')
      assert.deepEqual(err.diagnostics[0].location, { line: 2, column: 19 })
      return true
    }
  )
  // Likewise for a lexer/parser failure, which is a SyntaxError with a `diagnostic`.
  assert.throws(() => eng.compileGraph(''), (err) => {
    assert.ok(err instanceof SyntaxError)
    assert.equal(err.diagnostic.code, 'P004')
    assert.equal(err.diagnostic.stage, 'parser')
    return true
  })
  const after = eng.compileGraph(source)
  assert.equal(after.passes.length, before.passes.length)
  assert.deepEqual(after.passes, before.passes)
})

// Repeated and failed compiles above are adjacent. Compilation state (temp
// surface names, pass counters, program keys) is read from the modules the
// engine already evaluated, so the failure mode they cannot see is a diff kept
// between two calls rather than reset per call: an unrelated compile in the
// middle changes what the next compile of the same text produces.
test('an interleaved compile of different source does not shift the next graph', { skip }, () => {
  const source = 'search synth, filter\nnoise(seed: 1, scaleX: 50, scaleY: 50)\n.blur(radiusX: 8, radiusY: 8)\n.write(o0)\nrender(o0)'
  const other = 'search synth\nsolid(color: [0.2, 0.6, 0.9]).write(o0)\nrender(o0)'
  const first = eng.compileGraph(source)
  const otherGraph = eng.compileGraph(other)
  const second = eng.compileGraph(source)
  // The interleaved compile really did build a different graph, so it is a real disturbance.
  assert.notDeepEqual(otherGraph.passes, first.passes)
  assert.deepEqual(second.passes, first.passes, 'pass ids, programs and uniforms must not shift')
  assert.deepEqual(Object.keys(second.programs), Object.keys(first.programs))
  assert.equal(second.renderSurface, first.renderSurface)
})

// `compiledAt` is a timestamp, so it is the only field expected to differ; every
// structural field (passes, programs, outputs, render surface) must not. Multi-output
// programs are the plural case the three-pass chain above does not cover.
test('every structural field is stable across recompiles of a multi-output program', { skip }, () => {
  const source = 'search synth\nsolid(color: [1, 1, 1]).write(o0)\nsolid(color: [0, 0, 0]).write(o1)\nrender(o0)'
  const first = eng.compileGraph(source)
  const second = eng.compileGraph(source)
  // Both writes survive as separate global surfaces rather than one being folded away.
  assert.deepEqual(
    first.passes.map((pass) => pass.outputs.color),
    ['node_0_out', 'global_o0', 'node_2_out', 'global_o1'],
  )
  assert.deepEqual(second.passes, first.passes)
  assert.deepEqual(second.programs, first.programs)
  assert.equal(second.renderSurface, first.renderSurface)
  const differing = Object.keys(first).filter((key) => key !== 'compiledAt' && JSON.stringify(first[key]) !== JSON.stringify(second[key]))
  assert.deepEqual(differing, [], 'only compiledAt may differ between two compiles of the same source')
})

// A non-string source is a programming error, not a program text: it must be rejected
// before lexing rather than coerced (String(null) would lex as 'null' and report a
// misleading parser error far from the real mistake).
test('compileGraph rejects a non-string source with a TypeError', { skip }, () => {
  for (const bad of [null, undefined, 42, true, { source: 'search synth' }, ['search synth']]) {
    assert.throws(
      () => eng.compileGraph(bad),
      (err) => {
        assert.ok(err instanceof TypeError, `expected TypeError for ${String(bad)}`)
        assert.match(err.message, /must be a string/)
        return true
      },
    )
  }
})

// Empty and comment-only text carry no `search` directive, so they fail in the parser
// rather than producing an empty graph. Both forms reach the same diagnostic, which
// keeps an accidental empty string from looking like a valid no-op program.
test('empty, whitespace-only, and comment-only sources fail to parse', { skip }, () => {
  for (const source of ['', '   \n\t \n', '\n\n', '// nothing here', '/* block */']) {
    assert.throws(
      () => eng.compileGraph(source),
      (err) => {
        assert.ok(err instanceof SyntaxError, `expected SyntaxError for ${JSON.stringify(source)}`)
        assert.match(err.message, /search/)
        return true
      },
    )
  }
})

// Every line-ending convention reaches the same graph, and trailing blank lines are not
// a statement: a source that differs only in line structure must not change pass
// identity. Bare CR matters because some editors and legacy exporters write it alone.
test('line-ending and trailing-blank-line variants compile to the same graph', { skip }, () => {
  const body = 'search synth\nsolid(color: [0.1, 0.2, 0.3]).write(o0)\nrender(o0)'
  const reference = eng.compileGraph(body)
  for (const variant of [
    body.replaceAll('\n', '\r\n'),
    body.replaceAll('\n', '\r'),
    `${body}\n\n\n`,
    `\n\n${body}`,
  ]) {
    const graph = eng.compileGraph(variant)
    assert.deepEqual(
      graph.passes.map((pass) => pass.outputs.color),
      reference.passes.map((pass) => pass.outputs.color),
    )
    assert.equal(graph.renderSurface, reference.renderSurface)
  }
})

// No explicit `render(...)` leaves the last written surface as the render target rather
// than an undefined one, and a render of a surface that was never written is still a
// well-formed target (the graph does not silently retarget it to a written output).
test('an implicit or unwritten render surface is still reported verbatim', { skip }, () => {
  const implicit = eng.compileGraph('search synth\nsolid(color: [1, 0.5, 0]).write(o0)')
  assert.equal(implicit.renderSurface, 'o0')
  assert.deepEqual(implicit.passes.map((pass) => pass.outputs.color), ['node_0_out', 'global_o0'])

  const unwritten = eng.compileGraph('search synth\nsolid(color: [1, 0.5, 0]).write(o0)\nrender(o5)')
  assert.equal(unwritten.renderSurface, 'o5', 'the requested surface is not rewritten to o0')
  assert.deepEqual(unwritten.passes.map((pass) => pass.outputs.color), ['node_0_out', 'global_o0'])
})

// A byte-order mark ahead of the first directive is not skipped: it is reported as an
// unexpected character at 1:1 instead of being silently stripped, so a BOM saved by an
// editor surfaces at its real location instead of shifting every later column by one.
// The rejection is a lexer diagnostic (L001), not a parser one.
test('a leading byte-order mark is reported at line 1 column 1', { skip }, () => {
  assert.throws(
    () => eng.compileGraph('\uFEFFsearch synth\nsolid().write(o0)\nrender(o0)'),
    (err) => {
      assert.ok(err instanceof SyntaxError)
      assert.equal(err.diagnostic?.stage, 'lexer')
      assert.equal(err.diagnostic?.code, 'L001')
      assert.deepEqual(err.diagnostic?.location, { line: 1, column: 1 })
      assert.deepEqual(err.diagnostic?.span, { start: 0, end: 1 })
      return true
    },
  )
})
