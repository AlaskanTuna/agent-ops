function validPort(port: number): boolean {
  return Number.isInteger(port) && port > 0 && port <= 65535
}

export async function probeTcp(port: number, budgetMs: number): Promise<number> {
  if (!validPort(port) || !Number.isFinite(budgetMs) || budgetMs < 0) return 1
  const deadline = Date.now() + budgetMs
  for (;;) {
    try {
      const socket = await Bun.connect({ hostname: '127.0.0.1', port, socket: { data() {}, error() {} } })
      socket.end()
      return 0
    } catch {
      if (Date.now() >= deadline) return 1
      await Bun.sleep(50)
    }
  }
}

export async function probeModels(): Promise<number> {
  const port = Number(process.env.FANOUT_MS_PORT)
  const token = process.env.FANOUT_MS_TOKEN
  if (!validPort(port) || !token) return 1
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/models`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(8000)
    })
    if (!res.ok) return 1
    const body = (await res.json()) as { data?: unknown }
    const output = JSON.stringify(Array.isArray(body?.data) ? body.data : [])
    // A proxy can echo the request credentials in its response.
    if (output.includes(token)) return 1
    console.log(output)
    return 0
  } catch {
    return 1
  }
}
