// Call the built MCP server like a client would.
// Usage: node scripts/mcp-call.mjs <project> <tool> '<json args>' [image.png]   (repeat the last three per call)
import { writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const [project, ...calls] = process.argv.slice(2)
const client = new Client({ name: 'mcp-call', version: '0' })
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../dist-mcp/altium-mcp.mjs', import.meta.url)), project],
  }),
)
if (!calls.length) for (const tool of (await client.listTools()).tools) console.log(tool.name, '-', tool.description)
while (calls.length) {
  const name = calls.shift()
  const args = JSON.parse(calls.shift() ?? '{}')
  const image = calls[0]?.endsWith('.png') ? calls.shift() : undefined
  const start = performance.now()
  const result = await client.callTool({ name, arguments: args })
  console.log(`\n=== ${name} ${JSON.stringify(args)} ${Math.round(performance.now() - start)}ms${result.isError ? ' ERROR' : ''}`)
  for (const part of result.content) {
    if (part.type === 'text') console.log(part.text)
    else if (image) await writeFile(image, Buffer.from(part.data, 'base64'))
  }
}
await client.close()
