// Based on Fish Pocket's page SDK. Only this publication can use the handler.
(() => {
  const handler = window.webkit.messageHandlers.miniData
  const call = (method, key, value) => handler.postMessage(JSON.stringify({method,key,value}))
  const storage = Object.freeze({
    get: key => call('get',key),
    set: (key,value) => call('set',key,value),
    remove: key => call('remove',key),
    keys: () => call('keys')
  })
  let worker
  const background = {
    async start() {
      const code = await call('background')
      if (worker) return
      const url = URL.createObjectURL(new Blob([code], {type:'text/javascript'}))
      try { worker = new Worker(url) } finally { URL.revokeObjectURL(url) }
    },
    stop() { worker?.terminate(); worker = null },
    status() { return {running:!!worker} },
    post(value) { worker?.postMessage(value) }
  }
  addEventListener('pagehide', background.stop)
  window.fishpocket = Object.freeze({storage, background, fetch: window.fetch.bind(window)})
})()
