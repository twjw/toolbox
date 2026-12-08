import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { autoAlias } from '../packages/ts/vite-auto-alias/index'
import { buildDropLog } from '../packages/ts/vite-build-drop-log/index'
import { cycleConvertPngAndWebp } from '../packages/ts/vite-cycle-convert-png-and-webp/index'
import { injectEnv } from '../packages/ts/vite-inject-env/index'
import { mergePublic } from '../packages/ts/vite-merge-public/index'
import { mockApis } from '../packages/ts/vite-mock-apis/index'
import { i18n } from '../packages/ts/vite-react-i18n/src/plugin'
import { pageRoutes } from '../packages/ts/vite-react-page-routes/src/plugin'
import sharp from '../packages/ts/vite-cycle-convert-png-and-webp/node_modules/sharp/lib/index.js'

sharp.cache(false)

async function fixture(run: (dir: string) => Promise<void>) {
	const dir = await fs.mkdtemp(
		path.join(process.env.PI_SCRATCH_DIR || os.tmpdir(), 'wtbx-test-'),
	)
	try {
		await run(dir)
	} finally {
		await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
	}
}

test('auto alias reads JSONC paths and strips wildcard', async () =>
	fixture(async dir => {
		const filepath = path.join(dir, 'tsconfig.json')
		await fs.writeFile(
			filepath,
			'{ // comment\n "compilerOptions": { "paths": { "@/*": ["src/*"], "@env": ["env.ts"] } } }',
		)
		assert.deepEqual(autoAlias({ filepath }).config().resolve.alias, {
			'@': '/src',
			'@env': '/env.ts',
		})
	}))

test('drop log only applies to build', () => {
	const plugin = buildDropLog()
	assert.equal(plugin.config({}, { command: 'serve' }), undefined)
	assert.deepEqual(
		plugin.config({}, { command: 'build' }).build.rolldownOptions.output.minify.compress,
		{ dropConsole: true, dropDebugger: true },
	)
})

test('inject env exposes only configured properties', () => {
	const plugin = injectEnv({
		env: { mode: 'test', vite: { enabled: true }, privateValue: 'unused' },
		propNames: ['mode', 'vite'],
	})
	plugin.config()
	assert.equal(plugin.resolveId.handler('unrelated'), undefined)
	const id = plugin.resolveId.handler('~env-config')
	assert.match(plugin.load.handler(id), /"mode":"test"/)
	assert.match(plugin.load.handler(id), /"enabled":true/)
	assert.doesNotMatch(plugin.load.handler(id), /privateValue/)
	assert.equal(plugin.load.handler('unrelated'), undefined)
})

test('public merge preserves later directory precedence and nested files', async () =>
	fixture(async dir => {
		const publicDir = path.join(dir, 'public')
		const distDir = path.join(dir, 'dist')
		for (const part of ['common', 'theme'])
			await fs.mkdir(path.join(publicDir, part, 'nested'), { recursive: true })
		await fs.writeFile(path.join(publicDir, 'common', 'nested', 'same.txt'), 'common')
		await fs.writeFile(path.join(publicDir, 'common', 'only.txt'), 'keep')
		await fs.writeFile(path.join(publicDir, 'theme', 'nested', 'same.txt'), 'theme')
		const plugin = mergePublic({ publicDir, distDir, dirNames: ['common', 'theme'] })
		assert.equal((await plugin.config({}, { command: 'build' })).publicDir, false)
		await plugin.closeBundle()
		assert.equal(
			await fs.readFile(path.join(distDir, 'mp', 'nested', 'same.txt'), 'utf8'),
			'theme',
		)
		assert.equal(await fs.readFile(path.join(distDir, 'mp', 'only.txt'), 'utf8'), 'keep')
	}))

test('image conversion creates missing PNG and WebP without rewriting existing counterparts', async () =>
	fixture(async dir => {
		for (const ext of ['png', 'webp'])
			await fs.mkdir(path.join(dir, ext, 'nested'), { recursive: true })
		const image = { create: { width: 2, height: 2, channels: 3 as const, background: 'red' } }
		await sharp(image)
			.png()
			.toFile(path.join(dir, 'png', 'nested', 'a.png'))
		await sharp(image)
			.webp()
			.toFile(path.join(dir, 'webp', 'nested', 'b.webp'))
		const plugin = cycleConvertPngAndWebp({ dirs: [dir] })
		await plugin.config()
		const png = path.join(dir, 'png', 'nested', 'b.png')
		const webp = path.join(dir, 'webp', 'nested', 'a.webp')
		assert.equal((await sharp(png).metadata()).format, 'png')
		assert.equal((await sharp(webp).metadata()).format, 'webp')
		const before = await fs.stat(webp)
		await plugin.config()
		assert.equal((await fs.stat(webp)).mtimeMs, before.mtimeMs)
	}))

test('mock plugin registers only development middleware and watcher hooks', () => {
	const plugin = mockApis()
	const routes: string[] = []
	const events: string[] = []
	plugin.configureServer({
		middlewares: { use: (route: string) => routes.push(route) },
		watcher: { on: (event: string) => events.push(event) },
	})
	assert.deepEqual(routes, ['/mock-api'])
	assert.deepEqual(events, ['add', 'change', 'unlink'])
	assert.equal(plugin.buildStart, undefined)
})

test('i18n generates lazy dictionaries, ignores unrelated modules, and supports integrated formats', async () =>
	fixture(async dir => {
		await fs.writeFile(path.join(dir, 'en.ts'), 'export default {hello:"Hello"}')
		const plugin = i18n({ dirs: [dir] })
		await plugin.configResolved()
		assert.equal(plugin.resolveId.handler('unrelated'), undefined)
		assert.match(plugin.load.handler(plugin.resolveId.handler('~i18n')), /en\.ts/)
		assert.equal(plugin.load.handler('unrelated'), undefined)
		const integrated = { hello: { 'English(en)': 'Hello' } }
		for (const ext of ['json', 'ts'] as const) {
			const dest = path.join(dir, ext)
			await fs.mkdir(dest)
			const p = i18n({ dirs: [dest], uniteDictionaries: integrated, uniteFileType: ext })
			await p.configResolved()
			assert.match(await fs.readFile(path.join(dest, `en.${ext}`), 'utf8'), /Hello/)
		}
	}))

test('routes merge directories and generate a lazy route virtual module', async () =>
	fixture(async dir => {
		const roots = ['common', 'theme'].map(n => path.join(dir, n))
		for (const root of roots) await fs.mkdir(path.join(root, 'home'), { recursive: true })
		await fs.writeFile(
			path.join(roots[0], 'home', 'page.tsx'),
			'export default function Page(){return null}',
		)
		await fs.writeFile(
			path.join(roots[1], 'home', 'page.tsx'),
			'export default function Page(){return null}',
		)
		const plugin = pageRoutes({ pages: roots })
		plugin.configResolved()
		assert.equal(plugin.resolveId.handler('unrelated'), undefined)
		const code = plugin.load.handler(plugin.resolveId.handler('~page-routes'))
		assert.match(code, /home/)
		assert.match(code, /theme.*home.*page\.tsx/)
		assert.equal(plugin.load.handler('unrelated'), undefined)
	}))

test('Rolldown resolves filtered virtual env and removes build logs', async () =>
	fixture(async dir => {
		const { build } = await import(
			'../packages/ts/vite-build-drop-log/node_modules/vite/dist/node/index.js'
		)
		const entry = path.join(dir, 'entry.js')
		await fs.writeFile(
			entry,
			`import { envConfig } from '~env-config'; console.log('REMOVE_ME'); debugger; export const mode = envConfig.mode;`,
		)
		const result = await build({
			configFile: false,
			root: dir,
			logLevel: 'silent',
			plugins: [injectEnv({ env: { mode: 'fixture' }, propNames: ['mode'] }), buildDropLog()],
			build: { write: false, lib: { entry, formats: ['es'], fileName: 'entry' } },
		})
		const outputs = Array.isArray(result) ? result : [result]
		const code = outputs
			.flatMap(output => ('output' in output ? output.output : []))
			.filter(chunk => chunk.type === 'chunk')
			.map(chunk => chunk.code)
			.join('')
		assert.match(code, /fixture/)
		assert.doesNotMatch(code, /REMOVE_ME|console[.]log|debugger/)
	}))

test('custom virtual env name is filtered by prefix and resolved exactly', () => {
	const plugin = injectEnv({
		env: { value: 7 },
		propNames: ['value'],
		importModuleName: 'a.b',
		exportModuleName: 'config',
	})
	plugin.config()
	assert.equal(plugin.resolveId.filter.id.test('~a.b'), true)
	assert.equal(plugin.resolveId.filter.id.test('ordinary-module'), false)
	assert.equal(plugin.resolveId.handler('~axb'), undefined)
	const id = plugin.resolveId.handler('~a.b')
	assert.equal(plugin.load.filter.id.test(id), true)
	assert.match(plugin.load.handler(id), /const config = /)
})

test('i18n defaults integrated dictionaries to JSON and does not generate when not configured', async () =>
	fixture(async dir => {
		const p = i18n({ dirs: [dir], uniteDictionaries: { hello: { 'English(en)': 'Hello' } } })
		await p.configResolved()
		assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir, 'en.json'), 'utf8')), {
			hello: 'Hello',
		})
		assert.equal(p.resolveId.filter.id.test('~i18n'), true)
		assert.equal(p.resolveId.filter.id.test('~~i18n.jsx'), true)
		assert.equal(p.resolveId.handler('~~i18n.jsx'), '~~i18n.jsx')
		assert.equal(p.resolveId.filter.id.test('~i18n-extra'), false)
		const empty = path.join(dir, 'empty')
		await fs.mkdir(empty)
		const q = i18n({ dirs: [empty] })
		await q.configResolved()
		assert.equal(q.load.handler(q.resolveId.handler('~i18n')), undefined)
		assert.deepEqual(await fs.readdir(empty), [])
	}))

test('route overrides work across three template levels', async () =>
	fixture(async dir => {
		const roots = ['common', 'base', 'last'].map(name => path.join(dir, name))
		for (const root of roots) await fs.mkdir(path.join(root, 'home'), { recursive: true })
		for (const root of roots)
			await fs.writeFile(
				path.join(root, 'home', 'page.tsx'),
				'export default function Page(){return null}',
			)
		const plugin = pageRoutes({ pages: roots })
		plugin.configResolved()
		assert.equal(plugin.resolveId.filter.id.test('~page-routes'), true)
		assert.equal(plugin.resolveId.filter.id.test('~~page-routes.jsx'), true)
		assert.equal(plugin.resolveId.handler('~~page-routes.jsx'), '~~page-routes.jsx')
		assert.equal(plugin.resolveId.filter.id.test('unrelated'), false)
		const code = plugin.load.handler(plugin.resolveId.handler('~page-routes'))
		assert.match(code, /last.*home.*page[.]tsx/)
		assert.doesNotMatch(code, /common.*home.*page[.]tsx/)
	}))

test('public merge generates development public directory and restores precedence on rebuild', async () =>
	fixture(async dir => {
		const publicDir = path.join(dir, 'public')
		for (const part of ['common', 'theme'])
			await fs.mkdir(path.join(publicDir, part), { recursive: true })
		await fs.writeFile(path.join(publicDir, 'common', 'same.txt'), 'common')
		await fs.writeFile(path.join(publicDir, 'theme', 'same.txt'), 'theme')
		const opts = { publicDir, dirNames: ['common', 'theme'] }
		const plugin = mergePublic(opts)
		assert.equal((await plugin.config({}, { command: 'serve' })).publicDir, publicDir)
		const result = path.join(publicDir, 'mp', 'same.txt')
		assert.equal(await fs.readFile(result, 'utf8'), 'theme')
		await fs.rm(path.join(publicDir, 'theme', 'same.txt'))
		await plugin.config({}, { command: 'serve' })
		assert.equal(await fs.readFile(result, 'utf8'), 'common')
	}))

test('public merge clears stale output and preserves empty directories', async () =>
	fixture(async dir => {
		const publicDir = path.join(dir, 'public')
		const distDir = path.join(dir, 'dist')
		await fs.mkdir(path.join(publicDir, 'common', 'empty'), { recursive: true })
		await fs.mkdir(path.join(publicDir, 'theme'), { recursive: true })
		await fs.mkdir(path.join(distDir, 'mp'), { recursive: true })
		await fs.writeFile(path.join(distDir, 'mp', 'stale.txt'), 'old')
		await fs.writeFile(path.join(publicDir, 'common', 'keep.txt'), 'current')
		const plugin = mergePublic({ publicDir, distDir, dirNames: ['common', 'theme'] })
		await plugin.config({}, { command: 'build' })
		await plugin.closeBundle()
		assert.deepEqual(await fs.readdir(path.join(distDir, 'mp')), ['empty', 'keep.txt'])
	}))

test('image scan leaves complete pairs unchanged and ignores unrelated directories', async () =>
	fixture(async dir => {
		for (const folder of ['png', 'webp', 'other']) await fs.mkdir(path.join(dir, folder))
		const image = { create: { width: 2, height: 2, channels: 3 as const, background: 'red' } }
		const png = path.join(dir, 'png', 'a.png')
		const webp = path.join(dir, 'webp', 'a.webp')
		await sharp(image).png().toFile(png)
		await sharp(image).webp().toFile(webp)
		await fs.copyFile(png, path.join(dir, 'other', 'b.png'))
		const before = await Promise.all([fs.readFile(png), fs.readFile(webp)])
		await cycleConvertPngAndWebp({ dirs: [dir] }).config()
		assert.deepEqual(await Promise.all([fs.readFile(png), fs.readFile(webp)]), before)
		assert.deepEqual(await fs.readdir(path.join(dir, 'other')), ['b.png'])
	}))
