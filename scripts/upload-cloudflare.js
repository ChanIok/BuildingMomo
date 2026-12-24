import { execSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { loadLocalEnv } from './local-env.js'

loadLocalEnv()

function readOrigin(key) {
  const value = process.env[key]?.trim()
  const url = URL.canParse(value) && new URL(value)
  if (!url || url.protocol !== 'https:' || url.href !== url.origin + '/') {
    throw new Error(`${key} 应为不含路径的 HTTPS 地址，参见 .env.example`)
  }
  return url.origin
}

const name = process.env.MOMO_PAGES_PROJECT?.trim()
if (!name) throw new Error('请在 .env.local 或环境变量中设置 MOMO_PAGES_PROJECT')
const site = readOrigin('MOMO_PUBLIC_ORIGIN')
const origin = readOrigin('MOMO_ORIGIN_URL')
if (site === origin) throw new Error('回源地址不能与站点地址相同')

const config = {
  name,
  pages_build_output_dir: '../../dist',
  compatibility_date: '2026-03-31',
  vars: { MOMO_PUBLIC_ORIGIN: site, MOMO_ORIGIN_URL: origin },
}
const pagesDir = new URL('../server/pages/', import.meta.url)
writeFileSync(new URL('wrangler.jsonc', pagesDir), JSON.stringify(config, null, 2) + '\n')
execSync('wrangler pages deploy --branch main ../../dist', { cwd: pagesDir, stdio: 'inherit' })
