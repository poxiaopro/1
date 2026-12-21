import { build } from 'esbuild'
import { resolve } from 'node:path'
await build({entryPoints:['legacy/Engine/agent.js'],bundle:true,globalName:'Pocket',platform:'browser',target:'safari17',alias:{'@zcode/contracts':resolve('legacy/Engine/contracts.js')},outfile:'App/agent.js',banner:{js:'// Includes ZCode 82a618d core modules, Apache-2.0. See LICENSE and NOTICE.md.'}})
