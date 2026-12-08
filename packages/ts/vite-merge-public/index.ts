import type { Plugin } from 'vite'
import path from 'path'
import fs from 'fs'

type MergePublicOptions = {
	distDir?: string
	publicDir?: string
	mergeDir?: string
	dirNames: string[]
}

const PLUGIN_NAME = 'wtbx-vite-merge-public'
const FULL_PLUGIN_NAME = `vite-plugin-${PLUGIN_NAME}`
const CONSOLE_NAME = `[${PLUGIN_NAME}]`

function _checkCopyFile(from: string, to: string) {
	const toDirPath = to.replace(/[^\\\/]+$/, '')
	const exists = fs.existsSync(toDirPath)
	if (!exists) fs.mkdirSync(toDirPath, { recursive: true })
	fs.copyFileSync(from, to)
}

function mergePublic(options: MergePublicOptions): any {
	const { distDir = 'dist', publicDir = 'public', mergeDir = 'mp', dirNames } = options || {}
	const publicRootPath = path.resolve(process.cwd(), publicDir)
	const absDirs = dirNames.map(e => path.resolve(publicRootPath, e))
	let buildPath: string
	let isBuild = false

	async function _createMp(buildPath: string) {
		const files = new Map<string, string>()
		const directories = new Set<string>()
		let needsOriginalCopy = false
		async function scan(root: string, relative = '') {
			for (const entry of await fs.promises.readdir(path.join(root, relative), {
				withFileTypes: true,
			})) {
				const key = path.join(relative, entry.name)
				if (entry.isDirectory()) {
					if (files.has(key)) needsOriginalCopy = true
					directories.add(key)
					await scan(root, key)
				} else if (entry.isFile()) {
					if (directories.has(key)) needsOriginalCopy = true
					files.set(key, path.join(root, key))
				} else {
					needsOriginalCopy = true
				}
			}
		}
		for (const dir of absDirs) await scan(dir)
		await fs.promises.rm(buildPath, { recursive: true, force: true })
		await fs.promises.mkdir(buildPath, { recursive: true })
		if (
			needsOriginalCopy ||
			(process.platform === 'win32' &&
				new Set([...files.keys(), ...directories].map(key => key.toLowerCase())).size !==
					files.size + directories.size)
		) {
			for (const dir of absDirs)
				await fs.promises.cp(dir, buildPath, { recursive: true, force: true })
			return
		}
		for (const dir of directories)
			await fs.promises.mkdir(path.join(buildPath, dir), { recursive: true })
		const entries = [...files]
		for (let i = 0; i < entries.length; i += 32) {
			const results = await Promise.allSettled(
				entries
					.slice(i, i + 32)
					.map(([key, source]) => fs.promises.copyFile(source, path.join(buildPath, key))),
			)
			for (const result of results) if (result.status === 'rejected') throw result.reason
		}
	}

	const plugin: Plugin = {
		name: FULL_PLUGIN_NAME,
		enforce: 'pre',
		async config(_, { command }) {
			console.log(`[LOG]${CONSOLE_NAME} 已開啟靜態資源合併功能...`)
			isBuild = command === 'build'

			if (!isBuild) {
				buildPath = path.resolve(publicRootPath, mergeDir)
				await _createMp(buildPath)
				fs.writeFileSync(path.resolve(buildPath, './.gitignore'), '*')
			}

			return {
				publicDir: isBuild ? false : publicDir,
			}
		},
		async closeBundle() {
			if (!isBuild) return
			await _createMp(path.resolve(process.cwd(), distDir, mergeDir))
		},
		configureServer(server) {
			function onEvent(type: 'unlink' | 'add' | 'change') {
				return (filepath: string) => {
					if (!filepath.includes(publicRootPath)) return

					const firstWordReg = /^[\/\\]([^\\\/]+)/
					const noRootFilepath = filepath.substring(publicRootPath.length)
					const fileDir = noRootFilepath.match(firstWordReg)?.[1]
					const dirIdx = dirNames.findIndex(e => e === fileDir)

					if (dirIdx === -1) return

					const noDirFilepath = noRootFilepath.substring(1).substring(fileDir!.length + 1)

					if (type === 'unlink') {
						if (dirIdx === 0) {
							if (dirNames.length === 0) {
								fs.rmSync(path.resolve(buildPath, noDirFilepath))
							} else {
								for (let i = 1; i < dirNames.length; i++) {
									if (fs.existsSync(path.resolve(publicRootPath, dirNames[i], noDirFilepath))) {
										break
									} else if (i === dirNames.length - 1) {
										fs.rmSync(path.resolve(buildPath, noDirFilepath))
									}
								}
							}
							return
						}

						for (let i = dirIdx - 1; i >= 0; i--) {
							const dirFilepath = path.resolve(publicRootPath, dirNames[i], noDirFilepath)
							const exists = fs.existsSync(dirFilepath)

							if (exists) {
								_checkCopyFile(dirFilepath, path.resolve(buildPath, noDirFilepath))
								break
							} else if (i === 0) {
								fs.rmSync(path.resolve(buildPath, noDirFilepath))
							}
						}
					} else {
						for (let i = dirNames.length - 1; i >= 0; i--) {
							const exists = fs.existsSync(
								path.resolve(publicRootPath, dirNames[i], noDirFilepath),
							)

							if (exists) {
								if (dirIdx < i) break

								_checkCopyFile(filepath, path.resolve(buildPath, noDirFilepath))
								break
							} else if (i === 0) {
								_checkCopyFile(filepath, path.resolve(buildPath, noDirFilepath))
							}
						}
					}
				}
			}

			server.watcher.on('change', onEvent('change'))
			server.watcher.on('add', onEvent('add'))
			server.watcher.on('unlink', onEvent('unlink'))
		},
	}

	return plugin
}

export type { MergePublicOptions }

export { mergePublic }
