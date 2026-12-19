#!/usr/bin/env node
// The bridge as a standalone command.
//
// The same code that runs inside DSH also runs on its own, which is what the
// cloud-sandbox and plain-server deployments use: a local OpenAI-compatible
// endpoint plus a provider row for whatever harness points at it.
//
//   node bin/wb-bridge.mjs login      # device login: print the QR url, wait for the scan
//   node bin/wb-bridge.mjs status     # who is signed in, how many models, which endpoint
//   node bin/wb-bridge.mjs models     # the live catalogue
//   node bin/wb-bridge.mjs serve      # run the OpenAI-compatible endpoint
//   node bin/wb-bridge.mjs key        # print the API key a client must send

import { clearAuth, ensureAuth, loadAuth } from '../lib/auth.js'
import { loadConfig, saveConfig } from '../lib/config.js'
import { evaluateGuard } from '../lib/guard.js'
import { createGateway } from '../lib/gateway.js'
import { fetchCatalog, fetchCredits, pollDeviceLogin, startDeviceLogin } from '../lib/upstream.js'

const command = process.argv[2] ?? 'status'
const flag = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback
}

let config = loadConfig()
const requestedRealm = flag('realm', config.realm)
if (requestedRealm !== config.realm) {
  // saveConfig returns the updated config — use it. Dropping it left the
  // in-memory realm stale: login would run against the old site but write its
  // token to the new site's file (or the other way round).
  config = saveConfig({ realm: requestedRealm })
}
const realm = config.realm

switch (command) {
  case 'login': {
    const started = await startDeviceLogin(config)
    console.log('扫码或用微信打开下面的链接完成登录：')
    console.log(started.authUrl)
    console.log('等待授权…（最多 10 分钟，Ctrl+C 取消）')
    const deadline = Date.now() + 10 * 60 * 1000
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, 3000))
      if (Date.now() > deadline) {
        console.error('登录超时：请重新执行 login，并确认打开的是本次输出的扫码链接')
        process.exit(1)
      }
      try {
        const result = await pollDeviceLogin(config, started.state)
        if (result.status === 'ok') {
          saveAuth(config.realm, result.auth)
          console.log(`已登录：${result.auth.nickname ?? result.auth.uid}（${config.realm}）`)
          process.exit(0)
        }
        if (result.status === 'error') {
          console.error(`登录失败：${result.error}`)
          process.exit(1)
        }
      } catch (error) {
        console.error(`登录轮询出错：${error?.message ?? error}`)
        process.exit(1)
      }
    }
  }

  case 'status': {
    const auth = await ensureAuth(config)
    let models = 0
    let catalogError = null
    let credits
    let creditGuard
    if (auth) {
      try {
        models = (await fetchCatalog(config, auth)).models.length
      } catch (error) {
        // Surface the reason: a silent "models: 0" hid the empty-picker bug.
        catalogError = String(error?.message ?? error)
      }
      try {
        credits = await fetchCredits(config, auth)
        const g = evaluateGuard(config.creditGuard, credits)
        creditGuard = config.creditGuard?.enabled === false ? 'off' : g.blocked ? 'block' : g.warn ? 'warn' : 'ok'
      } catch (error) {
        creditGuard = `unavailable: ${String(error?.message ?? error)}`
      }
    }
    console.log(
      JSON.stringify(
        {
          realm,
          signedIn: Boolean(auth),
          account: auth?.nickname ?? auth?.uid ?? null,
          models,
          catalogError,
          credits,
          creditGuard,
          endpoint: `http://127.0.0.1:${config.port}/v1`,
          apiKey: config.apiKey,
          stateDir: process.env.WORKBUDDY_BRIDGE_GO_HOME ?? '~/.dsh/workbuddy-bridge-go',
        },
        null,
        2,
      ),
    )
    break
  }

  case 'models': {
    const auth = await ensureAuth(config)
    if (!auth) {
      console.error('未登录，先跑 login')
      process.exit(1)
    }
    const catalog = await fetchCatalog(config, auth)
    for (const model of catalog.models) {
      console.log(
        `${model.id}\t${model.contextWindow}ctx\t${model.maxTokens}out\t${model.input.join('+')}`,
      )
    }
    break
  }

  case 'key': {
    console.log(config.apiKey)
    break
  }

  case 'logout': {
    clearAuth(realm)
    console.log(`已清除 ${realm} 的登录状态`)
    break
  }

  case 'serve': {
    const gateway = createGateway({
      config,
      ensureAuth,
      getModels: async () => {
        const auth = await ensureAuth(config)
        if (!auth) return []
        try {
          return (await fetchCatalog(config, auth)).models
        } catch {
          return []
        }
      },
      log: (entry) => console.error(JSON.stringify(entry)),
      startLogin: (cfg) => startDeviceLogin(cfg),
      pollLogin: (cfg, state) => pollDeviceLogin(cfg, state),
      // Without this the web login page reports success but no credential is
      // ever written, so /health and `status` keep saying signed out.
      onAuthenticated: (auth) => {
        saveAuth(config.realm, auth)
        console.error(`已登录：${auth.nickname ?? auth.uid ?? ''}（${config.realm}）`)
      },
      guardCheck: async () => {
        const auth = await ensureAuth(config)
        if (!auth) return undefined
        try {
          return evaluateGuard(config.creditGuard, await fetchCredits(config, auth))
        } catch (error) {
          // Fail open: a billing hiccup must not stop chat.
          console.error(`积分守护读取失败：${String(error?.message ?? error)}`)
          return undefined
        }
      },
    })
    const port = await gateway.listen(config.port)
    console.log(`OpenAI 兼容端点：http://127.0.0.1:${port}/v1`)
    console.log(`API Key：${config.apiKey}`)
    console.log('把这两项填进任何 OpenAI 兼容客户端；Ctrl+C 退出。')
    process.on('SIGINT', () => {
      void gateway.close().then(() => process.exit(0))
    })
    break
  }

  default:
    console.error(`未知命令：${command}`)
    console.error('可用：login | status | models | key | logout | serve')
    process.exit(2)
}
