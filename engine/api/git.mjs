import { check } from './fs.mjs'
import { IosGitAdapter } from '../zcode/ios-adapters.mjs'

export async function git(ctx, root) {
  check(ctx.method === 'POST', 405)
  const data = await ctx.json()
  const credentials = data.credentials ?? (data.password !== undefined ? data : undefined)
  return new IosGitAdapter().run(root, data.args ?? data.argv, { credentials, signal: ctx.signal, stdin: data.stdin })
}
