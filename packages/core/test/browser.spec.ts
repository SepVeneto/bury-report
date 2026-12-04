import { dom } from './helpers/dom-stub'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BuryReport } from '../src/browser/index'
import { LIFECYCLE, OPERATION_TRACK, REPORT_REQUEST } from '../src/constant'
import { readQueue } from '../src/utils'

const URL = 'http://report.example/record'

function getReport() {
  return (globalThis as any)[REPORT_REQUEST]
}

async function flush() {
  for (let i = 0; i < 25; i++) await Promise.resolve()
}

beforeEach(() => {
  vi.useFakeTimers()
  dom.bus.clear()
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }))
  delete (globalThis as any).__BR_MOCK_WORKER_FACTORY
  ;(dom.window as any).__BR_WORKER__ = undefined
  dom.localStorage.clear()
  dom.sessionStorage.clear()
  // 每个用例独立统计，避免静态状态串扰
  ;(BuryReport as any).cache = []
  ;(BuryReport as any).pluginsOrder = []
  ;(BuryReport as any).instance = undefined
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  ;(dom.window as any).__BR_WORKER__ = undefined
  ;(BuryReport as any).cache = []
  ;(BuryReport as any).instance = undefined
})

describe('条件1：网络波动 / 服务器宕机不影响宿主', () => {
  it('fetch 拒绝时不抛错、无未处理异常，后续上报仍正常', async () => {
    const fetchMock = vi.fn(() => Promise.reject(new Error('network down')))
    vi.stubGlobal('fetch', fetchMock)

    expect(() => new BuryReport({ url: URL, appid: 'a', report: true })).not.toThrow()
    const report = getReport()

    // 立即上报应同步返回，不阻塞宿主
    expect(() => report('custom', { a: 1 }, { immediate: true })).not.toThrow()
    await flush()
    expect(fetchMock).toHaveBeenCalled()

    // 恢复网络后继续上报
    fetchMock.mockResolvedValue({ ok: true })
    expect(() => report('custom', { a: 2 }, { immediate: true })).not.toThrow()
    await flush()
  })

  it('fetch 同步抛错（url 非法）时不抛错', () => {
    const fetchMock = vi.fn(() => {
      throw new TypeError('Invalid URL')
    })
    vi.stubGlobal('fetch', fetchMock)

    expect(() => new BuryReport({ url: URL, appid: 'a', report: true })).not.toThrow()
    expect(() => getReport()('custom', {}, { immediate: true })).not.toThrow()
  })

  it('worker 创建失败（如 CSP 限制）不抛错，数据降级由主线程发送', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal('fetch', fetchMock)
    // 不设置 mock factory，默认创建 worker 抛错

    expect(() => new BuryReport({ url: URL, appid: 'a', report: true })).not.toThrow()
    expect((dom.window as any).__BR_WORKER__).toBeUndefined()

    const report = getReport()
    expect(() => report('custom', { a: 1 }, { immediate: true })).not.toThrow()
    await flush()
    expect(() => report('track', { e: [] }, { store: false, immediate: true })).not.toThrow()
    await flush()

    expect(fetchMock).toHaveBeenCalledTimes(2)
    // 无 worker 时 store:false 的数据也并入主线程请求，不丢失
    const body = JSON.parse(fetchMock.mock.calls[1][1].body)
    expect(body.data.map((d: any) => d.type)).toEqual(['track'])
  })

  it('worker postMessage 抛错时不抛错，且后续上报正常', () => {
    const worker = {
      postMessage: vi.fn(() => {
        throw new Error('postMessage failed')
      }),
      onmessage: null as any,
    }
    vi.stubGlobal('__BR_MOCK_WORKER_FACTORY', () => worker)
    const fetchMock = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal('fetch', fetchMock)

    expect(() => new BuryReport({ url: URL, appid: 'a', report: true })).not.toThrow()
    expect(() => getReport()(OPERATION_TRACK, { e: [] }, { store: false, immediate: true })).not.toThrow()
    expect(worker.postMessage).toHaveBeenCalled()
  })

  it('worker 异常终止后再次上报不抛错，数据走主线程', () => {
    const worker = {
      postMessage: vi.fn(() => {
        throw new Error('postMessage failed')
      }),
      onmessage: null as any,
    }
    vi.stubGlobal('__BR_MOCK_WORKER_FACTORY', () => worker)
    const fetchMock = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal('fetch', fetchMock)

    new BuryReport({ url: URL, appid: 'a', report: true })
    // 触发一次 postMessage 失败后，模拟主线程把 worker 置空
    getReport()(OPERATION_TRACK, { e: [] }, { store: false, immediate: true })
    ;(dom.window as any).__BR_WORKER__ = undefined

    expect(() => getReport()('custom', { a: 1 }, { immediate: true })).not.toThrow()
    expect(fetchMock).toHaveBeenCalled()
  })
})

describe('条件2：开发者配置错误不影响宿主', () => {
  it('config 缺失或类型错误不抛错', () => {
    expect(() => new BuryReport(undefined as any)).not.toThrow()
    expect(() => new BuryReport({} as any)).not.toThrow()
    expect(() =>
      new BuryReport({
        url: 123 as any,
        appid: 'a',
        interval: 'bad' as any,
        network: 'x' as any,
        operationRecord: 'y' as any,
        report: true,
      }),
    ).not.toThrow()

    expect(() => getReport()('custom', {}, { immediate: true })).not.toThrow()
  })

  it('非法 interval 回退默认周期，不会造成疯狂轮询', () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal('fetch', fetchMock)

    new BuryReport({ url: URL, appid: 'a', report: true, interval: 'bad' as any })
    getReport()('custom', {})

    expect(fetchMock).not.toHaveBeenCalled()
    vi.advanceTimersByTime(10 * 1000 - 1)
    expect(fetchMock).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('插件初始化抛错不影响宿主', () => {
    class BadPlugin {
      name = 'badPlugin'
      init() {
        throw new Error('plugin broken')
      }
    }
    ;(BuryReport as any).registerPlugin(new BadPlugin())
    expect(() => new BuryReport({ url: URL, appid: 'a', report: true })).not.toThrow()
    // 宿主的上报功能仍可用
    expect(() => getReport()('custom', {}, { immediate: true })).not.toThrow()
  })
})

describe('异步加载插件（rrweb 场景）', () => {
  it('SDK 初始化后注册的插件立即初始化', () => {
    const initSpy = vi.fn()
    class LatePlugin {
      name = 'latePlugin'
      init(ctx: any) {
        initSpy(ctx)
      }
    }

    new BuryReport({ url: URL, appid: 'a', report: true })
    ;(BuryReport as any).registerPlugin(new LatePlugin())

    expect(initSpy).toHaveBeenCalledTimes(1)
    expect(initSpy.mock.calls[0][0]).toBeInstanceOf(BuryReport)
  })

  it('SDK 初始化后注册的插件同样受 enable 开关过滤', () => {
    const initSpy = vi.fn()
    class LateNetworkPlugin {
      name = 'NetworkPlugin'
      init() {
        initSpy()
      }
    }

    new BuryReport({ url: URL, appid: 'a', report: true, network: { enable: false } })
    ;(BuryReport as any).registerPlugin(new LateNetworkPlugin())

    expect(initSpy).not.toHaveBeenCalled()
  })

  it('插件初始化抛错不影响宿主', () => {
    const initSpy = vi.fn(() => {
      throw new Error('plugin broken')
    })
    class BrokenPlugin {
      name = 'brokenPlugin'
      init() {
        initSpy()
      }
    }

    new BuryReport({ url: URL, appid: 'a', report: true })
    expect(() => (BuryReport as any).registerPlugin(new BrokenPlugin())).not.toThrow()
    expect(initSpy).toHaveBeenCalledTimes(1)
  })
})

describe('上报数据可靠性', () => {
  it('fetch 失败保留队列，成功后清空', async () => {
    const fetchMock = vi.fn(() => Promise.reject(new Error('down')))
    vi.stubGlobal('fetch', fetchMock)

    new BuryReport({ url: URL, appid: 'a', report: true })
    getReport()('custom', { a: 1 }, { immediate: true })
    await flush()
    expect(readQueue()).toHaveLength(1)

    fetchMock.mockResolvedValue({ ok: true })
    getReport()('custom', { a: 2 }, { immediate: true })
    await flush()
    expect(readQueue()).toEqual([])
  })

  it('服务端响应状态不参与判定，请求完成后清理队列', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 500 })
    vi.stubGlobal('fetch', fetchMock)

    new BuryReport({ url: URL, appid: 'a', report: true })
    getReport()('custom', { a: 1 }, { immediate: true, flush: true })
    await flush()

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(readQueue()).toEqual([])
  })

  it('fetch 失败后按周期自动重试', async () => {
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValue({ ok: true })
    vi.stubGlobal('fetch', fetchMock)

    new BuryReport({ url: URL, appid: 'a', report: true })
    getReport()('custom', { a: 1 }, { immediate: true })
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(readQueue()).toHaveLength(1)

    // 下个周期自动重试并成功
    vi.advanceTimersByTime(10 * 1000)
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(readQueue()).toEqual([])
  })

  it('普通请求进行中触发 keepalive 后仍会排空未发送的数据', async () => {
    let resolveNormal: any
    let normalCalls = 0
    const fetchMock = vi.fn((_url: string, init: any) => {
      if (!init.keepalive && normalCalls++ === 0) {
        return new Promise(resolve => {
          resolveNormal = resolve
        })
      }
      return Promise.resolve({ ok: true })
    })
    vi.stubGlobal('fetch', fetchMock)

    new BuryReport({ url: URL, appid: 'a', report: true })
    const report = getReport()
    report('first', { blob: 'x'.repeat(32 * 1024) }, { immediate: true, flush: true })
    report('second', { blob: 'x'.repeat(32 * 1024) }, { flush: true })

    // 普通请求尚未结束，页面隐藏触发 keepalive；keepalive 预算只能带走第一条
    dom.window.dispatchEvent(new Event('pagehide'))
    expect(fetchMock.mock.calls.some(call => call[1].keepalive)).toBe(true)

    resolveNormal({ ok: true })
    await flush()

    // keepalive 预算外的数据保留到下一个普通发送批次，不能因当前请求结束而立即补发。
    expect(fetchMock.mock.calls.length).toBe(2)
    vi.advanceTimersByTime(10 * 1000)
    await flush()

    expect(fetchMock.mock.calls.length).toBeGreaterThan(2)
    expect(readQueue()).toEqual([])
  })

  it('请求进行中新增的普通上报会等待下一个发送批次', async () => {
    let resolveFirst: any
    const fetchMock = vi.fn(() => {
      if (!resolveFirst) {
        return new Promise(resolve => {
          resolveFirst = resolve
        })
      }
      return Promise.resolve({ ok: true })
    })
    vi.stubGlobal('fetch', fetchMock)

    new BuryReport({ url: URL, appid: 'a', report: true })
    const report = getReport()

    report('first', { i: 1 }, { immediate: true })
    report('second', { i: 2 }, { flush: true })
    expect(readQueue().map(item => item.type)).toEqual(['first', 'second'])

    resolveFirst({ ok: true })
    await flush()

    expect(fetchMock).toHaveBeenCalledTimes(1)

    // 普通日志不能因为当前请求结束而立即补发，避免接口并发导致请求风暴。
    vi.advanceTimersByTime(10 * 1000)
    await flush()

    expect(fetchMock).toHaveBeenCalledTimes(2)
    const body = JSON.parse(fetchMock.mock.calls[1][1].body)
    expect(body.data.map(item => item.type)).toEqual(['second'])
    expect(readQueue()).toEqual([])
  })

  it('keepalive 发送按大小分片，避免单请求超限', () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal('fetch', fetchMock)

    new BuryReport({ url: URL, appid: 'a', report: true })
    const report = getReport()
    for (let i = 0; i < 100; i++) report('custom', { blob: 'x'.repeat(1024) })
    vi.advanceTimersByTime(1000) // 内存 → localStorage 队列
    fetchMock.mockClear()

    dom.window.dispatchEvent(new Event('pagehide'))

    expect(fetchMock.mock.calls.length).toBeGreaterThan(1)
    let total = 0
    for (const call of fetchMock.mock.calls) {
      const body = JSON.parse(call[1].body)
      expect(JSON.stringify(body).length).toBeLessThanOrEqual(48 * 1024 + 2048)
      total += body.data.length
    }
    // keepalive 总量受浏览器预算限制
    expect(total).toBeGreaterThan(0)
    expect(total).toBeLessThanOrEqual(100)
    // 超出 keepalive 预算的生命周期记录不删除，留待下次会话
    expect(readQueue().some((d: any) => d.type === LIFECYCLE)).toBe(true)
  })

  it('store:false 内存缓存允许短时突发并保留500条', () => {
    new BuryReport({ url: URL, appid: 'a', report: true })
    const report = getReport()
    for (let i = 0; i < 60; i++) report('track', { i }, { store: false })
    expect((BuryReport as any).cache).toHaveLength(60)
    expect((BuryReport as any).cache[0].data.i).toBe(0)
    expect((BuryReport as any).cache[59].data.i).toBe(59)
  })

  it('store:false 缓存同时受4MB字节上限约束，避免大对象刷爆内存', () => {
    new BuryReport({ url: URL, appid: 'a', report: true })
    const report = getReport()
    for (let i = 0; i < 6; i++) {
      report('large', { response: `record-${i}:` + 'x'.repeat(1024 * 1024) }, { store: false })
    }

    const cache = (BuryReport as any).cache
    const bytes = cache.reduce((sum: number, item: any) => sum + item.data.response.length, 0)
    expect(cache.length).toBeLessThanOrEqual(4)
    expect(bytes).toBeLessThanOrEqual(4 * 1024 * 1024)
    expect(cache[cache.length - 1].data.response.startsWith('record-5:')).toBe(true)
  })

  it('嵌套自定义对象同样按实际字符串体积裁剪', () => {
    new BuryReport({ url: URL, appid: 'a', report: true })
    const report = getReport()
    for (let i = 0; i < 6; i++) {
      report('large-nested', {
        nested: {
          payload: `record-${i}:` + 'x'.repeat(1024 * 1024),
        },
      }, { store: false })
    }

    const cache = (BuryReport as any).cache
    const bytes = cache.reduce(
      (sum: number, item: any) => sum + item.data.nested.payload.length,
      0,
    )
    expect(cache.length).toBeLessThanOrEqual(4)
    expect(bytes).toBeLessThanOrEqual(4 * 1024 * 1024)
    expect(cache[cache.length - 1].data.nested.payload.startsWith('record-5:')).toBe(true)
  })

  it('录屏交给 worker 后主线程立即释放，长期离线也不堆积大对象', async () => {
    let worker: any
    worker = {
      onmessage: null as any,
      postMessage: vi.fn((message: any) => {
        worker.onmessage({ data: { type: 'accepted', id: message.id } })
      }),
    }
    vi.stubGlobal('__BR_MOCK_WORKER_FACTORY', () => worker)

    new BuryReport({ url: URL, appid: 'a', report: true })
    const report = getReport()
    for (let i = 0; i < 30; i++) {
      report(OPERATION_TRACK, { events: Array.from({ length: 1000 }, (_, j) => ({ i, j })) }, {
        store: false,
        immediate: true,
      })
      await flush()
    }

    expect(worker.postMessage).toHaveBeenCalled()
    expect((BuryReport as any).cache).toEqual([])
  })

  it('worker 发送失败时保留缓存并降级主线程，数据不丢', async () => {
    const worker = {
      postMessage: vi.fn(() => {
        throw new Error('worker dead')
      }),
      onmessage: null as any,
    }
    vi.stubGlobal('__BR_MOCK_WORKER_FACTORY', () => worker)
    const fetchMock = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal('fetch', fetchMock)

    new BuryReport({ url: URL, appid: 'a', report: true })
    getReport()(OPERATION_TRACK, { e: [] }, { store: false, immediate: true })
    await flush()

    // worker 已降级，缓存保留
    expect((dom.window as any).__BR_WORKER__).toBeUndefined()
    expect((BuryReport as any).cache).toHaveLength(1)

    // 下次发送由主线程完成并清空
    getReport()('custom', { a: 1 }, { immediate: true })
    await flush()
    expect((BuryReport as any).cache).toEqual([])
    const bodies = fetchMock.mock.calls.map(call => JSON.parse(call[1].body))
    expect(bodies.some(body => body.data.some((d: any) => d.type === OPERATION_TRACK))).toBe(true)
  })
})

describe('生命周期与常规上报', () => {
  it('pagehide 触发立即上报且不抛错', () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal('fetch', fetchMock)

    new BuryReport({ url: URL, appid: 'a', report: true })
    expect(() => dom.window.dispatchEvent(new Event('pagehide'))).not.toThrow()
    expect(fetchMock).toHaveBeenCalled()
    const body = JSON.parse(fetchMock.mock.calls[0][1].body)
    expect(body.data[0].type).toBe(LIFECYCLE)
  })

  it('visibilitychange(hidden) 触发立即上报且不抛错', () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal('fetch', fetchMock)

    new BuryReport({ url: URL, appid: 'a', report: true })
    Object.defineProperty(dom.document, 'visibilityState', { value: 'hidden', configurable: true })
    expect(() => dom.document.dispatchEvent(new Event('visibilitychange'))).not.toThrow()
    expect(fetchMock).toHaveBeenCalled()
  })

  it('自定义上报会携带 appid 与记录结构', () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal('fetch', fetchMock)

    new BuryReport({ url: URL, appid: 'my-app', report: true })
    getReport()('custom', { hello: 1 }, { immediate: true })

    expect(fetchMock).toHaveBeenCalledWith(
      URL,
      expect.objectContaining({ method: 'post', mode: 'no-cors' }),
    )
    const body = JSON.parse(fetchMock.mock.calls[0][1].body)
    expect(body.appid).toBe('my-app')
    expect(body.data[0]).toMatchObject({ appid: 'my-app', type: 'custom', data: { hello: 1 } })
  })
})
