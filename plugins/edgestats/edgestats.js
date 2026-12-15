;(function () {
  // Reloading plugins in Stash runs this again without reloading the page.
  // The newest copy takes over, so there's only ever one top bar button and
  // watch time isn't counted twice.
  const instanceId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`
  window.edgestatsInstance = instanceId
  const isCurrentInstance = () => window.edgestatsInstance === instanceId

  // ===== UTILITY FUNCTIONS =====

  // Extra console output for troubleshooting; turn on by running
  // localStorage.setItem('edgestats_debug', '1') in the browser console
  const DEBUG = (() => {
    try {
      return localStorage.getItem('edgestats_debug') === '1'
    } catch (e) {
      return false
    }
  })()
  function debugLog(...args) {
    if (DEBUG) console.log('[Edge]', ...args)
  }

  async function callGQL(query) {
    const response = await fetch('/graphql', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query }),
    })
    if (!response.ok) {
      throw new Error(`GraphQL request failed: ${response.statusText}`)
    }
    const result = await response.json()
    if (result.errors) {
      throw new Error(result.errors[0]?.message || 'GraphQL query failed')
    }
    return result.data
  }

  // Settings are defined in each plugin's yml (O Stats' are read for its
  // session break). Stash lists them sorted by key, so
  // the keys are numbered to keep them in order; the number is stripped off.
  async function getPluginSettings(pluginId = 'edgestats') {
    try {
      const data = await callGQL('query { configuration { plugins } }')
      const saved = data.configuration?.plugins?.[pluginId] || {}
      const settings = {}
      Object.keys(saved).forEach((key) => {
        settings[key.replace(/^\d+[a-z]?_/, '')] = saved[key]
      })
      return settings
    } catch (e) {
      console.warn('[Edge] Failed to load plugin settings:', e)
      return {}
    }
  }

  function createEl(tag, className, text) {
    const node = document.createElement(tag)
    if (className) node.className = className
    if (text !== undefined && text !== null) node.innerText = text
    return node
  }

  function openInNewTab(link, href) {
    link.href = href
    link.target = '_blank'
    link.rel = 'noopener noreferrer'
  }

  // To the nearest minute: 30 seconds or more rounds up. Under 30 seconds
  // in all stays in seconds.
  function roundToMinute(seconds) {
    return seconds < 30 ? seconds : Math.round(seconds / 60) * 60
  }

  // "1h 5m", "12m", "20s"
  function formatDuration(seconds) {
    seconds = roundToMinute(seconds)
    const hours = Math.floor(seconds / 3600)
    const minutes = Math.floor((seconds % 3600) / 60)
    if (hours > 0) return `${hours}h ${minutes}m`
    if (minutes > 0) return `${minutes}m`
    if (seconds > 0) return `${Math.floor(seconds)}s`
    return '0m'
  }

  // Longer spans get days: "1d 17h 41m"
  function formatLongDuration(seconds) {
    seconds = roundToMinute(seconds)
    const days = Math.floor(seconds / 86400)
    if (days === 0) return formatDuration(seconds)
    const hours = Math.floor((seconds % 86400) / 3600)
    const minutes = Math.floor((seconds % 3600) / 60)
    return `${days}d ${hours}h ${minutes}m`
  }

  // Toggles in the panel (edges only in Sessions) are remembered in this
  // browser rather than saved as plugin settings
  function loadLayoutChoice(key, fallback = false) {
    try {
      const saved = localStorage.getItem(key)
      return saved === null ? fallback : saved === '1'
    } catch (e) {
      return fallback
    }
  }

  function saveLayoutChoice(key, on) {
    try {
      localStorage.setItem(key, on ? '1' : '0')
    } catch (e) {}
  }

  // Dates and times follow Stash's interface language (Settings > Interface),
  // or the browser's when Stash has none set. Read again each time the
  // panel loads, so a change in Stash shows up without reloading the page.
  let stashLocale = null
  async function loadLocale() {
    try {
      const data = await callGQL('query { configuration { interface { language } } }')
      stashLocale = data.configuration?.interface?.language || null
    } catch (e) {
      debugLog('Failed to load Stash language:', e)
    }
  }
  function getLocale() {
    const candidates = [stashLocale, ...(navigator.languages || []), navigator.language]
    for (const locale of candidates) {
      if (!locale) continue
      try {
        if (Intl.DateTimeFormat.supportedLocalesOf(locale).length) return locale
      } catch (e) {}
    }
    return undefined
  }

  // "9:42pm" in a 12-hour locale (am/pm kept short), "21:42" in a 24-hour one.
  // period is the am/pm part, empty in a 24-hour locale.
  function clockParts(date) {
    const parts = new Intl.DateTimeFormat(getLocale(), {
      hour: 'numeric',
      minute: '2-digit',
    }).formatToParts(date)
    let text = ''
    let period = ''
    parts.forEach((part) => {
      if (part.type === 'dayPeriod') {
        // "PM" / "p.m." → "pm", right after the minutes
        if (/^[ap]\.?\s?m\.?$/i.test(part.value)) {
          period = part.value.replace(/[.\s]/g, '').toLowerCase()
          text = text.replace(/\s+$/, '')
          text += period
        } else {
          period = part.value
          text += part.value
        }
      } else {
        text += part.value
      }
    })
    return { text: text.trim(), period }
  }

  function formatClock(date) {
    return clockParts(date).text
  }

  // "Thu, Nov 12"
  function formatDayShort(date) {
    return date.toLocaleDateString(getLocale(), {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
    })
  }

  // YYYY-MM-DD in local time
  function getLocalDateString(date) {
    const year = date.getFullYear()
    const month = String(date.getMonth() + 1).padStart(2, '0')
    const day = String(date.getDate()).padStart(2, '0')
    return `${year}-${month}-${day}`
  }

  function getTodayDate() {
    return getLocalDateString(new Date())
  }

  // Watch time per day as plain seconds (older O Stats data stored
  // { totalTime })
  function getWatchSeconds(dayData) {
    if (dayData && typeof dayData === 'object' && 'totalTime' in dayData) {
      return dayData.totalTime || 0
    }
    return Number(dayData) || 0
  }

  const plural = (n, word) =>
    `${n} ${word}${n === 1 ? '' : word === 'O' ? "'s" : 's'}`

  // ===== PAGE CHANGES =====
  // Stash is a single-page app, so pages change without a reload. One
  // watcher, run at most every 100ms, puts the top bar button back when
  // Stash redraws the bar and finds the scene player.
  const pageHandlers = []
  let pageCheckQueued = false

  function onPageChange(handler) {
    pageHandlers.push(handler)
    queuePageCheck()
  }

  function queuePageCheck() {
    if (pageCheckQueued || !isCurrentInstance()) return
    pageCheckQueued = true
    setTimeout(() => {
      pageCheckQueued = false
      pageHandlers.forEach((handler) => handler(window.location.pathname))
    }, 100)
  }

  window.PluginApi?.Event?.addEventListener?.('stash:location', queuePageCheck)
  window.addEventListener('popstate', queuePageCheck)
  new MutationObserver(queuePageCheck).observe(document.body, {
    childList: true,
    subtree: true,
  })

  // ===== DATA SOURCE =====
  // O Stats already tracks watch time, playback and image O's. When it's
  // installed its data is used and nothing is tracked here; otherwise Edge
  // Stats tracks the same things itself (edgesaver.py), in the same
  // layout. Both files are always read and merged, so history from before
  // O Stats was installed (or after it was removed) is kept.
  let dataSourcePromise = null
  function getDataSource() {
    if (!dataSourcePromise) {
      dataSourcePromise = (async () => {
        let plugins = []
        try {
          plugins = (await callGQL('query { plugins { id enabled } }')).plugins
        } catch (e) {
          // Older Stash versions don't say whether a plugin is enabled
          try {
            plugins = (await callGQL('query { plugins { id } }')).plugins
          } catch (e2) {
            console.warn('[Edge] Failed to list plugins:', e2)
          }
        }
        const ostats = (plugins || []).find((plugin) => plugin.id === 'ostats')
        return ostats && ostats.enabled !== false ? 'ostats' : 'edgestats'
      })()
    }
    return dataSourcePromise
  }

  async function fetchDataFile(path) {
    try {
      const response = await fetch(`${path}?t=${Date.now()}`, {
        cache: 'no-store',
      })
      if (!response.ok) return null
      return await response.json()
    } catch (e) {
      return null
    }
  }

  // Watch time, image O's and playback from O Stats and from this plugin,
  // merged: the larger total for each day, every stretch once (by id) and
  // every image O once
  async function loadWatchData() {
    const [odata, legacy, own] = await Promise.all([
      fetchDataFile('/plugin/ostats/assets/odata.json'),
      fetchDataFile('/plugin/ostats/assets/watch_data.json'),
      fetchDataFile('/plugin/edgestats/assets/edgedata.json'),
    ])
    const sources = [
      odata,
      !odata && legacy ? { watch_time: legacy } : null,
      own,
    ].filter((source) => source && typeof source === 'object')

    const watchTime = {}
    const imageOHistory = {}
    const playback = new Map()
    sources.forEach((source) => {
      Object.entries(source.watch_time || {}).forEach(([day, value]) => {
        watchTime[day] = Math.max(watchTime[day] || 0, getWatchSeconds(value))
      })
      Object.entries(source.image_o_history || {}).forEach(([id, times]) => {
        if (!Array.isArray(times)) return
        imageOHistory[id] = [...new Set([...(imageOHistory[id] || []), ...times])]
      })
      if (Array.isArray(source.playback)) {
        source.playback.forEach((stretch) => playback.set(stretch.id, stretch))
      }
    })
    return {
      found: sources.length > 0,
      watchTime,
      imageOHistory,
      playback: [...playback.values()],
    }
  }

  function runPluginOperation(args, { keepalive = false } = {}) {
    return fetch('/graphql', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // keepalive lets the request finish while the page is closing
      keepalive,
      body: JSON.stringify({
        query: `mutation ($args: Map) {
          runPluginOperation(plugin_id: "edgestats", args: $args)
        }`,
        variables: { args },
      }),
    }).then(async (response) => {
      const result = await response.json()
      if (!response.ok || result.errors) {
        throw new Error(
          result.errors?.[0]?.message || `HTTP ${response.status}`,
        )
      }
      return result.data.runPluginOperation
    })
  }

  // ===== WATCH TIME TRACKING =====
  // Only without O Stats, and the same way O Stats does it: time comes from
  // the main scene player's own progress, so pauses, buffering and seeking
  // aren't counted. Seconds are sent every minute and whenever playback
  // stops or the page is left, with the playback stretches (one scene played
  // with no break longer than a minute) the videos watched come from.
  //
  // A video's first 30 seconds are held, and dropped if another video
  // starts before then, unless Stash counts it as played (or it gets an O)
  // first, so videos clicked through aren't saved.
  let trackingOwn = false
  getDataSource().then((source) => {
    trackingOwn = source === 'edgestats'
    debugLog(trackingOwn ? 'Tracking watch time' : 'Using O Stats data')
    queuePageCheck()
  })

  const SAVE_INTERVAL_MS = 60000
  const STRETCH_BREAK_MS = 60000
  const MIN_SAVED_SECONDS = 30

  let pendingSeconds = 0 // watched but not saved yet
  let pendingDay = null // the day those seconds belong to
  let currentStretch = null // the stretch playing now
  const unsavedStretches = new Map() // id -> stretch, changed since saved

  let visitSceneId = null // the video playing now
  let visitSaving = false // past its first 30 seconds, or counted
  let heldSeconds = 0
  const heldStretches = new Map()
  const countedScenes = new Set() // counted by Stash before playing here

  function isOnScenePage() {
    return /^\/scenes\/\d+/.test(window.location.pathname)
  }

  // The scene the player is actually playing, from its stream address. When
  // a video ends and the next one starts, the page moves on a moment before
  // the player does.
  function getVideoSceneId(video) {
    return (
      /\/scene\/(\d+)\/stream/.exec(video.currentSrc || '')?.[1] ||
      /^\/scenes\/(\d+)/.exec(window.location.pathname)?.[1] ||
      null
    )
  }

  // A different video: what was held for the last one is dropped
  function startVisit(sceneId) {
    if (sceneId === visitSceneId) return
    if (heldSeconds > 0) {
      debugLog(
        `Scene ${visitSceneId} played ${Math.round(heldSeconds)}s: not saved`,
      )
    }
    visitSceneId = sceneId
    // Carrying on after a reload, or already counted
    const recalled = recallStretch()
    visitSaving =
      countedScenes.delete(sceneId) ||
      (recalled?.scene === sceneId && !!recalled.saving)
    heldSeconds = 0
    heldStretches.clear()
  }

  function startSaving() {
    visitSaving = true
    if (heldSeconds > 0) addPlayedSeconds(heldSeconds)
    heldStretches.forEach((stretch, id) => {
      stretch.saving = true
      unsavedStretches.set(id, stretch)
    })
    heldSeconds = 0
    heldStretches.clear()
    if (currentStretch?.saving) rememberStretch(currentStretch)
  }

  // Stash counted a play of (or an O on) a scene
  function countScene(sceneId) {
    if (sceneId !== visitSceneId) {
      countedScenes.add(sceneId)
    } else if (!visitSaving) {
      debugLog(`Scene ${sceneId} counted by Stash: saving it`)
      startSaving()
    }
  }

  function addPlayed(seconds, sceneId) {
    if (!sceneId) return
    startVisit(sceneId)
    const stretch = addPlayedStretch(seconds, sceneId)
    if (visitSaving) {
      addPlayedSeconds(seconds)
      if (!stretch.saving) {
        stretch.saving = true
        rememberStretch(stretch)
      }
      unsavedStretches.set(stretch.id, stretch)
      return
    }
    heldSeconds += seconds
    heldStretches.set(stretch.id, stretch)
    if (heldSeconds >= MIN_SAVED_SECONDS) startSaving()
  }

  // The stretch playing now is remembered in this tab, so reloading the
  // page carries on with it instead of starting a new one
  const STRETCH_KEY = 'edgestats_current_stretch'
  let stretchRememberedAt = 0
  function rememberStretch(stretch) {
    try {
      sessionStorage.setItem(STRETCH_KEY, JSON.stringify(stretch))
    } catch (e) {}
  }
  function recallStretch() {
    try {
      return JSON.parse(sessionStorage.getItem(STRETCH_KEY) || 'null')
    } catch (e) {
      return null
    }
  }

  function addPlayedStretch(seconds, sceneId) {
    const now = Date.now()
    if (!currentStretch) currentStretch = recallStretch()
    const isNew =
      !currentStretch ||
      currentStretch.scene !== sceneId ||
      now - currentStretch.endMs > STRETCH_BREAK_MS
    if (isNew) {
      currentStretch = {
        id: `${now.toString(36)}${Math.random().toString(36).slice(2, 7)}`,
        scene: sceneId,
        startMs: now - seconds * 1000,
        endMs: now,
        seconds: 0,
      }
    }
    currentStretch.endMs = now
    currentStretch.seconds += seconds
    if (isNew || now - stretchRememberedAt > 5000) {
      rememberStretch(currentStretch)
      stretchRememberedAt = now
    }
    return currentStretch
  }

  function addPlayedSeconds(seconds) {
    const today = getTodayDate()
    // Past midnight: save what belongs to yesterday first
    if (pendingDay && pendingDay !== today) saveWatchTime()
    pendingDay = today
    pendingSeconds += seconds
  }

  // Send the whole seconds collected so far (the rest stays for next time)
  // and the stretches that changed
  function saveWatchTime({ keepalive = false } = {}) {
    if (!trackingOwn) return
    if (currentStretch) rememberStretch(currentStretch)
    const seconds = Math.floor(pendingSeconds)
    const stretches = [...unsavedStretches.values()]
    if (seconds <= 0 && stretches.length === 0) return
    const day = pendingDay || getTodayDate()
    pendingSeconds -= Math.max(0, seconds)
    unsavedStretches.clear()

    const playback = stretches.map((stretch) => ({
      id: stretch.id,
      scene: stretch.scene,
      start: Math.floor(stretch.startMs / 1000),
      end: Math.ceil(stretch.endMs / 1000),
      seconds: Math.round(stretch.seconds),
    }))
    runPluginOperation(
      {
        mode: 'add',
        day,
        seconds: Math.max(0, seconds),
        playback: JSON.stringify(playback),
      },
      { keepalive },
    )
      .then((total) =>
        debugLog(
          `Saved ${seconds}s for ${day} (${total}s), ${playback.length} stretch(es)`,
        ),
      )
      .catch((err) => {
        console.error('[Edge] Failed to save watch time:', err)
        // Keep the seconds and stretches to try again with the next save
        if (pendingDay === day && seconds > 0) pendingSeconds += seconds
        stretches.forEach((stretch) => {
          if (!unsavedStretches.has(stretch.id)) {
            unsavedStretches.set(stretch.id, stretch)
          }
        })
      })
  }

  function trackPlayer(video) {
    if (video.dataset.edgeTracking === instanceId) return
    video.dataset.edgeTracking = instanceId
    debugLog('Tracking scene player')

    let lastMediaTime = video.currentTime
    let lastClockTime = performance.now()

    function resetBaseline() {
      lastMediaTime = video.currentTime
      lastClockTime = performance.now()
    }

    video.addEventListener('timeupdate', () => {
      if (!isCurrentInstance() || !trackingOwn) return
      const now = performance.now()
      const played =
        (video.currentTime - lastMediaTime) / (video.playbackRate || 1)
      const elapsed = (now - lastClockTime) / 1000
      lastMediaTime = video.currentTime
      lastClockTime = now
      // Normal playback moves forward about as fast as the clock. Seeks
      // jump further (or backwards), so they're left out.
      if (played > 0 && played <= elapsed + 1 && isOnScenePage()) {
        addPlayed(played, getVideoSceneId(video))
      }
    })
    video.addEventListener('seeking', resetBaseline)
    video.addEventListener('play', resetBaseline)
    video.addEventListener('pause', () => saveWatchTime())
    video.addEventListener('ended', () => saveWatchTime())
  }

  let wasOnScenePage = false
  onPageChange(() => {
    if (!trackingOwn) return
    const onScenePage = isOnScenePage()
    // Left a scene page: save what was watched there
    if (wasOnScenePage && !onScenePage) saveWatchTime()
    wasOnScenePage = onScenePage
    if (!onScenePage) return
    const video = document.querySelector('.scene-player-container video')
    if (video) trackPlayer(video)
  })

  setInterval(() => {
    if (isCurrentInstance()) saveWatchTime()
  }, SAVE_INTERVAL_MS)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && isCurrentInstance()) {
      saveWatchTime({ keepalive: true })
    }
  })
  window.addEventListener('pagehide', () => {
    if (isCurrentInstance()) saveWatchTime({ keepalive: true })
  })

  // ===== IMAGE O TRACKING =====
  // Also only without O Stats. Stash keeps only a count of O's for images,
  // so the time of each one is saved here once Stash confirms it, one at a
  // time in click order. A failed save is retried.
  const IMAGE_O_MUTATION = /\bimage(Increment|Decrement|Reset)O\b/
  const IMAGE_O_ACTIONS = {
    Increment: 'add',
    Decrement: 'remove',
    Reset: 'reset',
  }
  const IMAGE_O_RETRY_MS = 5000
  const pendingImageOs = []
  let sendingImageOs = false

  function queueImageO(imageId, action, time) {
    const change = { image_id: String(imageId), action, time, confirmed: false }
    pendingImageOs.push(change)
    return {
      confirm() {
        change.confirmed = true
        sendImageOs()
      },
      drop(reason) {
        console.warn(`[Edge] Image ${imageId}: ${action} O not saved:`, reason)
        const index = pendingImageOs.indexOf(change)
        if (index !== -1) pendingImageOs.splice(index, 1)
        sendImageOs()
      },
    }
  }

  async function sendImageOs() {
    if (sendingImageOs) return
    sendingImageOs = true
    try {
      while (pendingImageOs[0]?.confirmed) {
        const { confirmed, ...change } = pendingImageOs[0]
        await runPluginOperation({ mode: 'image_o', ...change })
        pendingImageOs.shift()
        debugLog(`Image ${change.image_id}: ${change.action} O saved`)
      }
    } catch (err) {
      console.error('[Edge] Failed to save image O, retrying:', err)
      setTimeout(sendImageOs, IMAGE_O_RETRY_MS)
    } finally {
      sendingImageOs = false
    }
  }

  // ===== STASH'S REQUESTS =====
  // Watched for O's (to update the top bar straight away) and, when
  // tracking here, for plays Stash counts and image O's
  const SCENE_COUNTED_MUTATION =
    /\bscene(AddPlay|IncrementPlayCount|AddO|IncrementO)\b/
  const O_CHANGED_MUTATION =
    /\b(scene(AddO|IncrementO|DeleteO|DecrementO|ResetO)|image(Increment|Decrement|Reset)O)\b/
  // Long enough for an image O to be saved (here or by O Stats) first
  const O_REFRESH_DELAY_MS = 3000

  const originalFetch = window.fetch
  window.fetch = function (input, init) {
    const request = originalFetch.apply(this, arguments)
    // The newest copy (wrapping this one) handles it
    if (!isCurrentInstance()) return request
    try {
      const body = typeof init?.body === 'string' ? init.body : ''
      if (!body.includes('mutation')) return request

      if (O_CHANGED_MUTATION.test(body)) {
        request
          .then(() => setTimeout(refreshStatus, O_REFRESH_DELAY_MS))
          .catch(() => {})
      }

      if (trackingOwn && SCENE_COUNTED_MUTATION.test(body)) {
        const sceneId = String(JSON.parse(body).variables?.id || '')
        if (sceneId) {
          request
            .then((response) => {
              if (response.ok) countScene(sceneId)
            })
            .catch(() => {})
        }
      }

      const match = trackingOwn && IMAGE_O_MUTATION.exec(body)
      if (match) {
        const { variables } = JSON.parse(body)
        // The time of the click, not of Stash's reply
        const time = new Date().toISOString()
        if (variables?.id) {
          const change = queueImageO(
            variables.id,
            IMAGE_O_ACTIONS[match[1]],
            time,
          )
          request
            .then(async (response) => {
              if (!response.ok) {
                change.drop(`Stash replied ${response.status}`)
                return
              }
              let result = null
              try {
                result = await response.clone().json()
              } catch (e) {
                debugLog("Couldn't read Stash's reply, saving anyway:", e)
              }
              if (result?.errors) change.drop(result.errors[0]?.message)
              else change.confirm()
            })
            .catch((err) => change.drop(err))
        }
      }
    } catch (e) {
      debugLog('Could not read a GraphQL request:', e)
    }
    return request
  }

  // ===== EDGE STATS =====
  // How long since your last O, the gaps between O's, the days without one
  // and your sessions, with the ones that had no O marked as edges.
  const DAY_MS = 864e5
  // Gap history shows this many of the latest gaps
  const GAPS_SHOWN = 30

  // "YYYY-MM-DD" as local midnight (new Date('YYYY-MM-DD') would be UTC)
  function parseLocalDate(dayStr) {
    const [year, month, day] = dayStr.split('-').map(Number)
    return new Date(year, month - 1, day)
  }

  // Every O as { time (ms), sceneId } or { time, imageId }, oldest first.
  // Only what the top bar needs; the panel works from the full scenes.
  function collectOs(scenes, imageOHistory, settings) {
    const os = []
    scenes.forEach((scene) => {
      ;(scene.o_history || []).forEach((timestamp) => {
        const time = new Date(timestamp).getTime()
        if (!isNaN(time)) os.push({ time, sceneId: String(scene.id) })
      })
    })
    if (!settings.ignoreImageOs) {
      Object.keys(imageOHistory).forEach((imageId) => {
        imageOHistory[imageId].forEach((timestamp) => {
          const time = new Date(timestamp).getTime()
          if (!isNaN(time)) os.push({ time, imageId: String(imageId) })
        })
      })
    }
    return os.sort((a, b) => a.time - b.time)
  }

  function splitDuration(ms) {
    const s = Math.max(0, Math.floor(ms / 1000))
    return {
      days: Math.floor(s / 86400),
      hours: Math.floor((s % 86400) / 3600),
      minutes: Math.floor((s % 3600) / 60),
      seconds: s % 60,
    }
  }

  // A gap between O's, short: "3d 4h", "5h 12m", "8m"
  function formatGap(ms) {
    const { days, hours, minutes } = splitDuration(ms)
    if (days > 0) return `${days}d ${hours}h`
    if (hours > 0) return `${hours}h ${minutes}m`
    return `${minutes}m`
  }

  // "3d 4h 12m"
  function formatGapLong(ms) {
    const { days, hours, minutes } = splitDuration(ms)
    return `${days}d ${hours}h ${minutes}m`
  }

  // ===== TOP BAR BUTTON =====
  // 💧 with the time since your last O, like "3d 4h"
  const NAV_ID = 'edgestats-nav'
  document.getElementById(NAV_ID)?.remove()

  const navState = { os: [], settings: {}, loaded: false }

  // Only the times of O's, so this stays quick on every page load
  async function refreshStatus() {
    if (!isCurrentInstance()) return
    try {
      const [settings, data, watchData] = await Promise.all([
        getPluginSettings(),
        callGQL(`query {
          findScenes(
            scene_filter: { o_counter: { value: 0, modifier: GREATER_THAN } }
            filter: { per_page: -1 }
          ) { scenes { id o_history } }
        }`),
        loadWatchData(),
        loadLocale(),
      ])
      navState.settings = settings
      navState.os = collectOs(
        data.findScenes?.scenes || [],
        watchData.imageOHistory,
        settings,
      )
      navState.loaded = true
      // The panel's numbers are only loaded when it opens
      if (panel) panel.data = null
    } catch (e) {
      console.warn('[Edge] Failed to load O history:', e)
    }
    updateNavButton()
  }

  function updateNavButton() {
    const button = document.getElementById(NAV_ID)
    if (!button) return
    const last = navState.os[navState.os.length - 1]
    const since = last ? Date.now() - last.time : 0
    button.querySelector('.es-nav-label').innerText =
      last && !navState.settings.hideNavbarTimer ? formatGap(since) : ''
    button.title = last
      ? `Edge Stats: ${formatGapLong(since)} since your last O`
      : 'Edge Stats'
  }

  function ensureNavButton() {
    if (document.getElementById(NAV_ID)) return
    const bar = document.querySelector('.navbar-buttons')
    if (!bar) return
    const button = createEl(
      'button',
      'btn btn-secondary minimal d-flex align-items-center h-100 es-nav-btn',
    )
    button.id = NAV_ID
    button.type = 'button'
    button.appendChild(createEl('span', 'es-nav-icon', '💧'))
    button.appendChild(createEl('span', 'es-nav-label'))
    button.addEventListener('click', openPanel)
    bar.prepend(button)
    updateNavButton()
  }

  onPageChange(ensureNavButton)
  refreshStatus()
  // The timer moves on; O's are checked again now and then in case one came
  // from another device
  setInterval(() => {
    if (isCurrentInstance()) updateNavButton()
  }, 30000)
  setInterval(refreshStatus, 10 * 60 * 1000)

  // ===== PANEL DATA =====
  // Scenes with an O or a play, with their history, in the same shape as
  // O Stats' so its sessions code works unchanged
  async function getScenes() {
    const data = await callGQL(`query {
      findScenes(
        scene_filter: {
          o_counter: { value: 0, modifier: GREATER_THAN }
          OR: { play_count: { value: 0, modifier: GREATER_THAN } }
        }
        filter: { per_page: -1 }
      ) {
        scenes {
          id
          title
          o_history
          play_history
          files { basename duration }
          paths { screenshot }
        }
      }
    }`)
    return (data.findScenes?.scenes || []).map((scene) => ({
      id: String(scene.id),
      title: scene.title || null,
      o_history: Array.isArray(scene.o_history) ? scene.o_history : [],
      play_history: Array.isArray(scene.play_history) ? scene.play_history : [],
      files: [
        {
          basename: scene.files?.[0]?.basename || '',
          duration: scene.files?.[0]?.duration || 0,
        },
      ],
      paths: { screenshot: scene.paths?.screenshot || '' },
    }))
  }

  // Images with an O, for their titles and thumbnails. A failure only
  // leaves image O's out.
  async function getImagesWithOs() {
    try {
      const data = await callGQL(`query {
        findImages(
          image_filter: { o_counter: { value: 0, modifier: GREATER_THAN } }
          filter: { per_page: -1 }
        ) {
          images { id title files { basename } paths { thumbnail } }
        }
      }`)
      return (data.findImages?.images || []).map((image) => ({
        id: String(image.id),
        title: image.title || null,
        files: [{ basename: image.files?.[0]?.basename || '' }],
        paths: { thumbnail: image.paths?.thumbnail || '' },
      }))
    } catch (e) {
      console.error('[Edge] Failed to load images:', e)
      return []
    }
  }

  // Each saved image O with its image: [{ image, time }]. Images that are
  // gone or back to no O's are left out.
  function getImageOEvents(images, imageOHistory) {
    const imagesById = new Map(images.map((image) => [image.id, image]))
    const events = []
    Object.keys(imageOHistory).forEach((imageId) => {
      const image = imagesById.get(imageId)
      if (!image) return
      imageOHistory[imageId].forEach((timestamp) => {
        const time = new Date(timestamp)
        if (!isNaN(time.getTime())) events.push({ image, time })
      })
    })
    return events
  }

  // O history by day, as O Stats builds it:
  //   dayMap:      day -> [{ scene, time }]
  //   imageDayMap: day -> [{ image, time }]
  //   dayTotals:   day -> number of O's, image O's included
  function buildOHistoryDayMap(scenes, imageOEvents) {
    const dayMap = new Map()
    const imageDayMap = new Map()
    const dayTotals = {}
    scenes.forEach((scene) => {
      scene.o_history.forEach((timestamp) => {
        const time = new Date(timestamp)
        if (!timestamp || isNaN(time.getTime())) return
        const day = getLocalDateString(time)
        if (!dayMap.has(day)) dayMap.set(day, [])
        dayMap.get(day).push({ scene, time })
        dayTotals[day] = (dayTotals[day] || 0) + 1
      })
    })
    imageOEvents.forEach(({ image, time }) => {
      const day = getLocalDateString(time)
      if (!imageDayMap.has(day)) imageDayMap.set(day, [])
      imageDayMap.get(day).push({ image, time })
      dayTotals[day] = (dayTotals[day] || 0) + 1
    })
    return { dayMap, imageDayMap, dayTotals }
  }

  // What a scene or an image links to and shows
  function highlightOf({ scene, image }) {
    return scene
      ? {
          href: `/scenes/${scene.id}`,
          cover: scene.paths.screenshot,
          title: scene.title || scene.files[0]?.basename || 'Untitled',
        }
      : {
          href: `/images/${image.id}`,
          cover: image.paths.thumbnail,
          title: image.title || image.files[0]?.basename || `Image ${image.id}`,
          isImage: true,
        }
  }

  // Everything the panel shows, worked out once per load
  function buildModel({
    scenes,
    images,
    watchData,
    settings,
    sessionBreak,
    sessionMinVideos = DEFAULT_SESSION_MIN_VIDEOS,
    showWatchedTime = false,
  }) {
    const imageOEvents = settings.ignoreImageOs
      ? []
      : getImageOEvents(images, watchData.imageOHistory)
    const oHistoryCache = buildOHistoryDayMap(scenes, imageOEvents)

    const os = []
    oHistoryCache.dayMap.forEach((events) =>
      events.forEach(({ scene, time }) =>
        os.push({ scene, time: time.getTime() }),
      ),
    )
    oHistoryCache.imageDayMap.forEach((events) =>
      events.forEach(({ image, time }) =>
        os.push({ image, time: time.getTime() }),
      ),
    )
    os.sort((a, b) => a.time - b.time)

    // Gaps between O's, oldest first; the one still going is added (and
    // kept up to date) by currentGap
    const finished = []
    for (let i = 1; i < os.length; i++) {
      finished.push({ from: os[i - 1], to: os[i], ms: os[i].time - os[i - 1].time })
    }
    const last = os[os.length - 1] || null

    const watchTotals = {}
    Object.keys(watchData.watchTime).forEach((day) => {
      watchTotals[day] = getWatchSeconds(watchData.watchTime[day])
    })

    const allSessions = buildSessions(
      watchData.playback,
      oHistoryCache,
      sessionBreak,
      scenes,
    )
    allSessions.forEach((session) => {
      session.isEdge = session.os.length === 0
    })
    // Sessions with too few videos aren't shown or counted as edges, but
    // still count toward time watched
    const sessions = allSessions.filter(
      (session) => session.videos.size >= sessionMinVideos,
    )

    return {
      os,
      last,
      finished,
      // The longest finished gap: the record to beat
      record: finished.reduce((a, b) => (!a || b.ms > a.ms ? b : a), null),
      oHistoryCache,
      watchTotals,
      sessions,
      allSessions,
      scenes,
      sessionBreak,
      showWatchedTime,
      // There's nothing to go on before the first O, so O-free days are
      // only counted from then
      firstDay: os.length ? getLocalDateString(new Date(os[0].time)) : null,
    }
  }

  // The gap still going, since the last O
  function currentGap(model) {
    if (!model.last) return null
    return {
      from: model.last,
      to: null,
      ms: Math.max(0, Date.now() - model.last.time),
      isCurrent: true,
    }
  }

  // Days with no O from one date to another (both included), counted from
  // the first O, and the longest run of them
  function countOFree(model, from, to) {
    const start =
      model.firstDay && getLocalDateString(from) < model.firstDay
        ? parseLocalDate(model.firstDay)
        : new Date(from.getFullYear(), from.getMonth(), from.getDate())
    const endKey = getLocalDateString(to)
    let free = 0
    let total = 0
    let run = 0
    let runStart = null
    let longest = { days: 0, from: null, to: null }
    for (
      const date = new Date(start);
      getLocalDateString(date) <= endKey;
      date.setDate(date.getDate() + 1)
    ) {
      const key = getLocalDateString(date)
      total++
      if (model.oHistoryCache.dayTotals[key]) {
        run = 0
        continue
      }
      free++
      if (run === 0) runStart = key
      run++
      if (run > longest.days) longest = { days: run, from: runStart, to: key }
    }
    return { free, total, longest }
  }

  // ===== SESSIONS =====
  // O Stats' sessions, worked out the same way so the two lists match:
  // playing with no break longer than the session break is one session, and
  // an O counts toward the session it happens in, or one that ended at most
  // 10 minutes before. A session with no O is an edge.
  const DEFAULT_SESSION_BREAK_MINUTES = 30
  // Only sessions with at least this many videos are shown and counted as
  // edges, like O Stats' Videos Needed for a Session
  const DEFAULT_SESSION_MIN_VIDEOS = 1
  const SESSION_O_GRACE_MS = 10 * 60 * 1000
  // Leeway for a play Stash logs a little before or after its stretch
  const SESSION_PLAY_GRACE_MS = 5 * 60 * 1000
  const SESSION_DAYS_PER_PAGE = 7
  const SESSION_MIN_STRETCH_SECONDS = 5

  // scenes need their play history, to tell which videos Stash counted as
  // watched
  function buildSessions(playback, oHistoryCache, breakMinutes, scenes) {
    const breakMs = breakMinutes * 60 * 1000
    const stretches = playback
      .map((stretch) => ({
        id: String(stretch.id),
        scene: String(stretch.scene),
        startMs: stretch.start * 1000,
        endMs: stretch.end * 1000,
        seconds: stretch.seconds || 0,
      }))
      // A few seconds is a blip, like the end of a video saved under the
      // next one before the scene was read from the player
      .filter(
        (stretch) =>
          stretch.endMs >= stretch.startMs &&
          stretch.seconds >= SESSION_MIN_STRETCH_SECONDS,
      )
      .sort((a, b) => a.startMs - b.startMs)

    // Viewings: one watch of a video. Playing it again (or an O on it) more
    // than its length after the viewing started, plus some leeway for
    // pauses, is watching it again, a viewing of its own. A video with no
    // known length is one viewing.
    const lengths = new Map(
      scenes.map((scene) => [
        String(scene.id),
        (scene.files[0]?.duration || 0) * 1000,
      ]),
    )
    // O's, scene and image
    const oEvents = []
    oHistoryCache.dayMap.forEach((events) =>
      events.forEach(({ scene, time }) => oEvents.push({ scene, time })),
    )
    oHistoryCache.imageDayMap.forEach((events) =>
      events.forEach(({ image, time }) => oEvents.push({ image, time })),
    )
    oEvents.sort((a, b) => a.time - b.time)
    const playTimes = new Map()
    scenes.forEach((scene) => {
      playTimes.set(
        String(scene.id),
        scene.play_history
          .map((timestamp) => new Date(timestamp).getTime())
          .filter((t) => !isNaN(t)),
      )
    })
    const oTimes = new Map()
    oEvents.forEach(({ scene, time }) => {
      if (!scene) return
      const sceneId = String(scene.id)
      if (!oTimes.has(sceneId)) oTimes.set(sceneId, [])
      oTimes.get(sceneId).push(time.getTime())
    })
    // Each viewing needs its own play from Stash (or an O)
    const isCounted = (viewing) =>
      viewing.os > 0 ||
      (playTimes.get(viewing.sceneId) || []).some(
        (t) =>
          t >= viewing.firstMs - SESSION_PLAY_GRACE_MS &&
          t <= viewing.lastMs + SESSION_PLAY_GRACE_MS,
      )

    // The stretches of a viewing from when Stash counted it on. A viewing
    // is split where it stopped for a while; parts before the first one
    // with a play (or an O) are dropped, like a video that started on its
    // own after another ended. Parts after it are resuming, so they're kept.
    function countedStretches(viewing) {
      const parts = []
      viewing.stretches.forEach((stretch) => {
        const last = parts[parts.length - 1]
        if (last && stretch.startMs - last.endMs <= SESSION_PLAY_GRACE_MS) {
          last.endMs = Math.max(last.endMs, stretch.endMs)
          last.stretches.push(stretch)
        } else {
          parts.push({
            startMs: stretch.startMs,
            endMs: stretch.endMs,
            stretches: [stretch],
          })
        }
      })
      const plays = playTimes.get(viewing.sceneId) || []
      const os = oTimes.get(viewing.sceneId) || []
      const kept = []
      let counted = false
      parts.forEach((part, i) => {
        // An O goes with the part it came during or soon after
        const oUntilMs = Math.min(
          parts[i + 1]?.startMs ?? Infinity,
          part.endMs + SESSION_O_GRACE_MS,
        )
        counted =
          counted ||
          plays.some(
            (t) =>
              t >= part.startMs - SESSION_PLAY_GRACE_MS &&
              t <= part.endMs + SESSION_PLAY_GRACE_MS,
          ) ||
          os.some(
            (t) => t >= part.startMs - SESSION_PLAY_GRACE_MS && t <= oUntilMs,
          )
        if (counted) kept.push(...part.stretches)
      })
      return kept
    }

    // Grouped once from everything that played, to find what Stash
    // counted, then again from just that, so videos clicked through don't
    // stretch a session, join two together or add to its time
    const counted = new Set()
    groupSessions(stretches).forEach((session) =>
      session.viewings.forEach((viewing) =>
        countedStretches(viewing).forEach((stretch) => counted.add(stretch)),
      ),
    )
    const sessions = groupSessions(
      stretches.filter((stretch) => counted.has(stretch)),
    )

    function groupSessions(stretches) {
      const sessions = []
      stretches.forEach((stretch) => {
        const last = sessions[sessions.length - 1]
        if (last && stretch.startMs - last.endMs <= breakMs) {
          last.endMs = Math.max(last.endMs, stretch.endMs)
          last.stretches.push(stretch)
        } else {
          sessions.push({
            id: stretch.id,
            startMs: stretch.startMs,
            endMs: stretch.endMs,
            stretches: [stretch],
          })
        }
      })
      sessions.forEach((session) => {
        session.start = new Date(session.startMs)
        session.end = new Date(session.endMs)
        session.viewings = []
        session.os = []
        session.stretches.forEach((stretch) => {
          const viewing = viewingAt(session, stretch.scene, stretch.startMs)
          viewing.seconds += stretch.seconds
          viewing.lastMs = Math.max(viewing.lastMs, stretch.endMs)
          viewing.stretches.push(stretch)
        })
      })
      // Each O to the session it belongs to. Both are in time order, so
      // this walks along them together instead of searching every session.
      let next = 0
      oEvents.forEach((event) => {
        const t = event.time.getTime()
        while (
          next < sessions.length &&
          sessions[next].endMs + SESSION_O_GRACE_MS < t
        ) {
          next++
        }
        const session = sessions[next]
        if (!session || t < session.startMs) return
        session.os.push(event)
        // An O on a scene played elsewhere (another player), or long after
        // it started, is a viewing of its own
        if (event.scene) {
          const viewing = viewingAt(session, String(event.scene.id), t)
          viewing.os++
          viewing.lastMs = Math.max(viewing.lastMs, t)
        }
      })
      return sessions
    }

    function viewingAt(session, sceneId, t) {
      const length = lengths.get(sceneId) || 0
      const viewing = session.viewings
        .filter(
          (v) => v.sceneId === sceneId && v.firstMs <= t + SESSION_PLAY_GRACE_MS,
        )
        .pop()
      if (
        viewing &&
        (!length || t - viewing.firstMs <= length + SESSION_PLAY_GRACE_MS)
      ) {
        return viewing
      }
      const fresh = {
        sceneId,
        seconds: 0,
        os: 0,
        firstMs: t,
        lastMs: t,
        stretches: [],
      }
      session.viewings.push(fresh)
      session.viewings.sort((a, b) => a.firstMs - b.firstMs)
      return fresh
    }

    sessions.forEach((session) => {
      session.os.sort((a, b) => a.time - b.time)
      session.viewings = session.viewings.filter(isCounted)
      session.seconds = session.viewings.reduce((sum, v) => sum + v.seconds, 0)
      // Each video once, in the order first watched, with all its viewings
      // added up; the ones after its first are marked as watched again
      session.videos = new Map()
      session.viewings.forEach((viewing) => {
        const video = session.videos.get(viewing.sceneId)
        viewing.again = !!video
        if (video) {
          video.seconds += viewing.seconds
          video.os += viewing.os
        } else {
          session.videos.set(viewing.sceneId, { ...viewing })
        }
      })
    })
    return sessions.filter(
      (session) => session.videos.size > 0 || session.os.length > 0,
    )
  }

  // "9:42–11:15pm"; the first am/pm is dropped when both match
  function formatClockRange(start, end) {
    const from = clockParts(start)
    const to = clockParts(end)
    if (from.period && from.period === to.period && from.text.endsWith(from.period)) {
      return `${from.text.slice(0, -from.period.length).trim()}–${to.text}`
    }
    return `${from.text}–${to.text}`
  }

  // "Today", "Yesterday", "Fri, Oct 31" (with the year if not this year)
  function formatSessionDay(date) {
    const day = getLocalDateString(date)
    const yesterday = new Date()
    yesterday.setDate(yesterday.getDate() - 1)
    if (day === getTodayDate()) return 'Today'
    if (day === getLocalDateString(yesterday)) return 'Yesterday'
    return date.toLocaleDateString(getLocale(), {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      ...(date.getFullYear() === new Date().getFullYear()
        ? {}
        : { year: 'numeric' }),
    })
  }

  // ===== PANEL =====
  // Opened from the top bar, over whatever page you're on
  let panel = null

  function openPanel() {
    if (panel) return
    const overlay = createEl('div', 'es-overlay')
    const dialog = createEl('div', 'es es-dialog')
    dialog.setAttribute('role', 'dialog')
    dialog.setAttribute('aria-label', 'Edge Stats')
    overlay.appendChild(dialog)
    overlay.addEventListener('mousedown', (e) => {
      if (e.target === overlay) closePanel()
    })
    const onKey = (e) => {
      if (e.key === 'Escape') closePanel()
    }
    document.addEventListener('keydown', onKey)
    document.body.appendChild(overlay)
    panel = {
      overlay,
      dialog,
      onKey,
      overflow: document.body.style.overflow,
      tick: null,
      data: null,
      renderId: 0,
    }
    document.body.style.overflow = 'hidden'
    renderPanel()
  }

  function closePanel() {
    if (!panel) return
    clearInterval(panel.tick)
    document.removeEventListener('keydown', panel.onKey)
    document.body.style.overflow = panel.overflow
    panel.overlay.remove()
    panel = null
  }

  async function loadPanelData() {
    const [settings, scenes, watchData, source] = await Promise.all([
      getPluginSettings(),
      getScenes(),
      loadWatchData(),
      getDataSource(),
      loadLocale(),
    ])
    const images = settings.ignoreImageOs ? [] : await getImagesWithOs()
    // With O Stats, its session settings, so the two session lists match.
    // A break or video count that isn't a positive number uses the default.
    const sessionSettings =
      source === 'ostats' ? await getPluginSettings('ostats') : settings
    const sessionBreak =
      Number(sessionSettings.sessionBreakMinutes) > 0
        ? Number(sessionSettings.sessionBreakMinutes)
        : DEFAULT_SESSION_BREAK_MINUTES
    const sessionMinVideos =
      Number(sessionSettings.sessionMinVideos) > 0
        ? Number(sessionSettings.sessionMinVideos)
        : DEFAULT_SESSION_MIN_VIDEOS
    const showWatchedTime = !!sessionSettings.showWatchedTime
    return {
      settings,
      scenes,
      images,
      watchData,
      source,
      sessionBreak,
      sessionMinVideos,
      showWatchedTime,
    }
  }

  async function renderPanel() {
    const own = panel
    const renderId = ++own.renderId
    clearInterval(own.tick)
    const { dialog } = own
    dialog.innerHTML = ''
    own.overlay.scrollTop = 0

    // Header: the title on the left, close on the right
    const hero = createEl('header', 'es-hero')
    const heroTitle = createEl('div', 'es-hero-title')
    const heroMark = createEl('div', 'es-hero-mark', '💧')
    heroTitle.appendChild(heroMark)
    const heroText = createEl('div')
    const heroName = createEl('h2', '', 'Edge Stats')
    heroText.appendChild(heroName)
    const heroSub = createEl('div', 'es-hero-sub', 'Loading…')
    heroText.appendChild(heroSub)
    heroTitle.appendChild(heroText)
    hero.appendChild(heroTitle)
    const actions = createEl('div', 'es-hero-actions')
    const closeBtn = createEl('button', 'es-btn es-btn-icon', '✕')
    closeBtn.title = 'Close'
    closeBtn.addEventListener('click', closePanel)
    actions.appendChild(closeBtn)
    hero.appendChild(actions)
    dialog.appendChild(hero)

    const loading = createEl('div', 'es-card es-loading', 'Loading…')
    dialog.appendChild(loading)

    try {
      if (!own.data) own.data = await loadPanelData()
    } catch (e) {
      console.error('[Edge] Failed to load:', e)
      if (panel === own) loading.innerText = 'Failed to load Edge Stats.'
      return
    }
    if (panel !== own || renderId !== own.renderId) return
    loading.remove()

    const model = buildModel(own.data)

    // The top bar can be ahead of this or behind it; use the fresher data
    navState.os = model.os.map(({ time }) => ({ time }))
    navState.settings = own.data.settings
    navState.loaded = true
    updateNavButton()

    // No Nut November: its own page, for each November with something in
    // it, opened from the header
    const nnnYears = getNnnYears(model)
    if (own.view === 'nnn' && nnnYears.length > 0) {
      if (!nnnYears.includes(own.nnnYear)) own.nnnYear = nnnYears[nnnYears.length - 1]
      heroMark.innerText = '🥜'
      heroMark.classList.add('is-nnn')
      heroName.innerText = 'No Nut November'
      const back = createEl('button', 'es-btn', '← Edge Stats')
      back.type = 'button'
      back.addEventListener('click', () => {
        own.view = 'main'
        renderPanel()
      })
      actions.prepend(back)
      if (nnnYears.length > 1) {
        const pager = createEl('div', 'es-pager')
        const prev = createEl('button', 'es-btn es-btn-icon', '‹')
        prev.title = 'Previous November'
        const label = createEl('span', 'es-pager-label', String(own.nnnYear))
        const next = createEl('button', 'es-btn es-btn-icon', '›')
        next.title = 'Next November'
        const index = nnnYears.indexOf(own.nnnYear)
        prev.disabled = index === 0
        next.disabled = index === nnnYears.length - 1
        prev.addEventListener('click', () => {
          own.nnnYear = nnnYears[index - 1]
          renderPanel()
        })
        next.addEventListener('click', () => {
          own.nnnYear = nnnYears[index + 1]
          renderPanel()
        })
        pager.append(prev, label, next)
        actions.prepend(pager)
      }
      own.tick = createNnnPage(dialog, model, own.nnnYear, nnnYears, heroSub)
      return
    }

    heroSub.innerText = model.last
      ? `Last O ${formatSessionDay(new Date(model.last.time))} at ${formatClock(new Date(model.last.time))}`
      : 'No O recorded yet'
    if (nnnYears.length > 0) {
      const nnnBtn = createEl('button', 'es-btn es-nnn-btn', '🥜 NNN')
      nnnBtn.type = 'button'
      nnnBtn.title = 'No Nut November stats'
      nnnBtn.addEventListener('click', () => {
        own.view = 'nnn'
        own.nnnYear = nnnYears[nnnYears.length - 1]
        renderPanel()
      })
      actions.prepend(nnnBtn)
    }

    const updateTimer = createTimer(dialog, model)
    own.tick = setInterval(updateTimer, 1000)

    createStats(dialog, model)
    createGapChart(dialog, model)

    const calendarSection = createSection(dialog, 'O-free Days')
    const sessionsSection = createSection(
      dialog,
      'Sessions',
      `A break of ${model.sessionBreak}+ minutes starts a new one`,
    )
    const sessions = createSessionsSection(sessionsSection, model)
    createOFreeCalendar(calendarSection, model, (key) => sessions.openDay(key))

    dialog.appendChild(
      createEl(
        'div',
        'es-source',
        own.data.source === 'ostats'
          ? 'Watch time and sessions from O Stats'
          : 'Watch time and sessions tracked by Edge Stats',
      ),
    )
  }

  function createSection(parent, title, note) {
    const section = createEl('section', 'es-section')
    const head = createEl('div', 'es-section-head')
    head.appendChild(createEl('h3', 'es-section-title', title))
    if (note) head.appendChild(createEl('span', 'es-section-note', note))
    section.appendChild(head)
    parent.appendChild(section)
    return section
  }

  // ===== TIMER =====
  // Days, hours, minutes and seconds since your last O, ticking, over a bar
  // that fills toward your longest gap. Past it, the timer turns gold.
  // Returns the function that moves it on.
  function createTimer(parent, model) {
    const card = createEl('div', 'es-card es-timer')
    parent.appendChild(card)
    if (!model.last) {
      card.appendChild(createEl('div', 'es-timer-label', 'No O recorded yet'))
      card.appendChild(
        createEl(
          'div',
          'es-timer-note',
          'The timer starts from your first O in Stash.',
        ),
      )
      return () => {}
    }

    card.appendChild(createEl('div', 'es-timer-label', 'Since your last O'))
    const units = createEl('div', 'es-timer-units')
    const values = ['days', 'hours', 'minutes', 'seconds'].map((name) => {
      const unit = createEl('div', 'es-timer-unit')
      const value = createEl('div', 'es-timer-value')
      unit.append(value, createEl('div', 'es-timer-name', name))
      units.appendChild(unit)
      return value
    })
    card.appendChild(units)

    const progress = createEl('div', 'es-progress')
    const fill = createEl('div', 'es-progress-fill')
    progress.appendChild(fill)
    card.appendChild(progress)
    const scale = createEl('div', 'es-progress-scale')
    const percentEl = createEl('span', 'es-progress-percent')
    const record = model.record
    scale.append(
      createEl('span', '', 'Last O'),
      percentEl,
      createEl('span', '', record ? `Record ${formatGap(record.ms)}` : 'No record yet'),
    )
    card.appendChild(scale)

    const note = createEl('div', 'es-timer-note')
    const time = new Date(model.last.time)
    const item = highlightOf(model.last)
    note.append(`Last O on ${formatDayShort(time)} at ${formatClock(time)} · `)
    const link = createEl('a', '', item.title)
    openInNewTab(link, item.href)
    note.appendChild(link)
    card.appendChild(note)

    function update() {
      const ms = Date.now() - model.last.time
      const parts = splitDuration(ms)
      ;[parts.days, parts.hours, parts.minutes, parts.seconds].forEach(
        (value, i) => (values[i].innerText = String(value).padStart(2, '0')),
      )
      const isRecord = !!record && ms > record.ms
      card.classList.toggle('is-record', isRecord)
      fill.style.width = `${record ? Math.min(1, ms / record.ms) * 100 : 100}%`
      percentEl.innerText = !record
        ? 'Your first gap'
        : isRecord
          ? `New record! 🏆 ${formatGap(ms - record.ms)} past it`
          : `${Math.floor((ms / record.ms) * 100)}% of your record`
    }
    update()
    return update
  }

  // ===== STATS =====
  function createStatCard(container, { icon, value, label, sub, accent }) {
    const card = createEl('div', 'es-card es-stat')
    if (accent) card.style.setProperty('--es-accent', accent)
    card.appendChild(createEl('div', 'es-stat-icon', icon))
    card.appendChild(createEl('div', 'es-stat-value', value))
    card.appendChild(createEl('div', 'es-stat-label', label))
    const subEl = createEl('div', 'es-stat-sub', sub || '')
    if (!sub) subEl.style.display = 'none'
    card.appendChild(subEl)
    container.appendChild(card)
    return subEl
  }

  const formatDayRange = (fromKey, toKey) =>
    fromKey === toKey
      ? formatDayShort(parseLocalDate(fromKey))
      : `${formatDayShort(parseLocalDate(fromKey))} – ${formatDayShort(parseLocalDate(toKey))}`

  // Streak records and O-free days, then edge records
  function createStats(parent, model) {
    const now = new Date()
    const current = currentGap(model)
    const gaps = current ? [...model.finished, current] : model.finished
    const longest = gaps.reduce((a, b) => (!a || b.ms > a.ms ? b : a), null)
    const average =
      model.finished.length > 0
        ? model.finished.reduce((sum, gap) => sum + gap.ms, 0) /
          model.finished.length
        : null

    const streaks = createEl('div', 'es-grid')
    createSection(parent, 'Streaks').appendChild(streaks)
    createStatCard(streaks, {
      icon: '⌛',
      value: longest ? formatGap(longest.ms) : '–',
      label: 'Longest Gap',
      sub: longest
        ? `${formatDayShort(new Date(longest.from.time))} – ${longest.to ? formatDayShort(new Date(longest.to.time)) : 'now, still going'}`
        : null,
      accent: 'var(--es-amber)',
    })
    createStatCard(streaks, {
      icon: '📏',
      value: average === null ? '–' : formatGap(average),
      label: 'Average Gap',
      sub: model.finished.length
        ? `Between ${model.finished.length + 1} O's`
        : null,
      accent: 'var(--es-purple)',
    })
    const month = countOFree(
      model,
      new Date(now.getFullYear(), now.getMonth(), 1),
      now,
    )
    createStatCard(streaks, {
      icon: '📅',
      value: String(month.free),
      label: 'O-free Days This Month',
      sub: `Of ${plural(month.total, 'day')}`,
      accent: 'var(--es-green)',
    })
    const year = countOFree(model, new Date(now.getFullYear(), 0, 1), now)
    createStatCard(streaks, {
      icon: '🗓️',
      value: String(year.free),
      label: 'O-free Days This Year',
      sub: `Of ${plural(year.total, 'day')}`,
      accent: 'var(--es-green)',
    })
    createStatCard(streaks, {
      icon: '🌱',
      value: plural(year.longest.days, 'day'),
      label: 'Longest O-free Run',
      sub: year.longest.days
        ? `${formatDayRange(year.longest.from, year.longest.to)}, this year`
        : null,
      accent: 'var(--es-green)',
    })

    // Edges: sessions with no O
    const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate())
    monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7))
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1)
    const since = (from) =>
      model.sessions.filter((session) => session.startMs >= from.getTime())
    const edgesIn = (list) => list.filter((session) => session.isEdge)
    const weekSessions = since(monday)
    const monthSessions = since(monthStart)
    const longestEdge = edgesIn(model.sessions).reduce(
      (a, b) => (!a || b.seconds > a.seconds ? b : a),
      null,
    )
    const afterLastO = model.allSessions.filter(
      (session) => !model.last || session.startMs > model.last.time,
    )

    const edges = createEl('div', 'es-grid')
    createSection(parent, 'Edges').appendChild(edges)
    createStatCard(edges, {
      icon: '💧',
      value: String(edgesIn(weekSessions).length),
      label: 'Edges This Week',
      sub: `Of ${plural(weekSessions.length, 'session')}`,
      accent: 'var(--es-purple)',
    })
    createStatCard(edges, {
      icon: '📆',
      value: String(edgesIn(monthSessions).length),
      label: 'Edges This Month',
      sub: `Of ${plural(monthSessions.length, 'session')}`,
      accent: 'var(--es-purple)',
    })
    createStatCard(edges, {
      icon: '⏳',
      value: longestEdge ? formatDuration(longestEdge.seconds) : '–',
      label: 'Longest Edge',
      sub: longestEdge
        ? `${formatSessionDay(longestEdge.start)}, ${formatClockRange(longestEdge.start, longestEdge.end)}`
        : null,
      accent: 'var(--es-pink)',
    })
    createStatCard(edges, {
      icon: '📺',
      value: formatLongDuration(
        afterLastO.reduce((sum, session) => sum + session.seconds, 0),
      ),
      label: 'Watched Since Last O',
      sub: `In ${plural(afterLastO.length, 'session')}`,
      accent: 'var(--es-green)',
    })
  }

  // ===== GAP HISTORY =====
  // A bar for each gap between O's, newest on the right: the latest 30.
  // The one still going is striped, and your record is gold.
  function createGapChart(parent, model) {
    const current = currentGap(model)
    const gaps = current ? [...model.finished, current] : model.finished
    if (gaps.length === 0) return
    const shown = gaps.slice(-GAPS_SHOWN)
    const longest = gaps.reduce((a, b) => (b.ms > a.ms ? b : a))

    const section = createSection(parent, 'Gap History')
    const card = createEl('div', 'es-card es-chart')
    card.style.setProperty('--es-accent', 'var(--es-purple)')
    section.appendChild(card)

    const head = createEl('div', 'es-chart-head')
    const titleWrap = createEl('div')
    titleWrap.appendChild(createEl('h4', 'es-chart-title', "Gaps Between O's"))
    const total = createEl('div', 'es-chart-total')
    total.append(
      createEl('strong', '', String(model.finished.length)),
      ` gap${model.finished.length === 1 ? '' : 's'}`,
      gaps.length > GAPS_SHOWN ? ` · the latest ${GAPS_SHOWN} shown` : '',
    )
    titleWrap.appendChild(total)
    head.appendChild(titleWrap)
    card.appendChild(head)

    const plot = createEl('div', 'es-chart-plot')
    plot.classList.toggle('is-dense', shown.length > 12)
    const grid = createEl('div', 'es-chart-grid')
    for (let i = 0; i < 4; i++) grid.appendChild(createEl('span'))
    plot.appendChild(grid)
    card.appendChild(plot)

    const maxMs = Math.max(1, ...shown.map((gap) => gap.ms))
    shown.forEach((gap) => {
      const col = createEl('div', 'es-chart-col')
      if (gap.isCurrent) col.classList.add('is-current')
      if (gap === longest) col.classList.add('is-record')
      const barArea = createEl('div', 'es-chart-bar-area')
      barArea.appendChild(createEl('div', 'es-chart-value', formatGap(gap.ms)))
      const bar = createEl('div', 'es-chart-bar')
      bar.style.height = `${(gap.ms / maxMs) * 100}%`
      bar.style.minHeight = '4px'
      barArea.appendChild(bar)
      col.appendChild(barArea)
      const end = gap.to ? new Date(gap.to.time) : null
      col.appendChild(
        createEl(
          'div',
          'es-chart-label',
          end
            ? end.toLocaleDateString(getLocale(), { month: 'short', day: 'numeric' })
            : 'Now',
        ),
      )
      const from = new Date(gap.from.time)
      col.title =
        `${formatDayShort(from)} ${formatClock(from)} → ` +
        `${end ? `${formatDayShort(end)} ${formatClock(end)}` : 'now'} · ` +
        `${formatGapLong(gap.ms)}${gap === longest ? ' · your record' : ''}`
      plot.appendChild(col)
    })
  }

  // ===== O-FREE CALENDAR =====
  // A year as a grid, one column per week (Monday first). Days without an O
  // glow green, brighter the more you watched; O days are dim with a blue
  // outline. Days before your first O aren't counted. Click a day with a
  // session to open it in Sessions.
  function createOFreeCalendar(parent, model, onPick) {
    const { dayTotals } = model.oHistoryCache
    const sessionDays = new Set(
      model.sessions.map((session) => getLocalDateString(session.start)),
    )

    const card = createEl('div', 'es-card es-chart es-heatmap')
    card.style.setProperty('--es-accent', 'var(--es-green)')
    parent.appendChild(card)

    const head = createEl('div', 'es-chart-head')
    const titleWrap = createEl('div')
    titleWrap.appendChild(createEl('h4', 'es-chart-title', 'Days Without an O'))
    const totalEl = createEl('div', 'es-chart-total')
    titleWrap.appendChild(totalEl)
    head.appendChild(titleWrap)
    const pager = createEl('div', 'es-pager')
    const prevBtn = createEl('button', 'es-btn es-btn-icon', '‹')
    prevBtn.title = 'Previous year'
    const periodLabel = createEl('span', 'es-pager-label')
    const nextBtn = createEl('button', 'es-btn es-btn-icon', '›')
    nextBtn.title = 'Next year'
    pager.append(prevBtn, periodLabel, nextBtn)
    head.appendChild(pager)
    card.appendChild(head)

    // The grid scrolls sideways on narrow screens instead of shrinking
    const scroller = createEl('div', 'es-heatmap-scroll')
    card.appendChild(scroller)
    const foot = createEl('div', 'es-heatmap-foot')
    card.appendChild(foot)

    const thisYear = new Date().getFullYear()
    const firstYear = model.firstDay
      ? parseLocalDate(model.firstDay).getFullYear()
      : thisYear
    let year = thisYear
    prevBtn.addEventListener('click', () => {
      if (year > firstYear) {
        year--
        render()
      }
    })
    nextBtn.addEventListener('click', () => {
      if (year < thisYear) {
        year++
        render()
      }
    })

    const formatDayLong = (date) =>
      date.toLocaleDateString(getLocale(), {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        year: 'numeric',
      })

    function render() {
      const todayStr = getTodayDate()
      periodLabel.innerText = String(year)
      prevBtn.disabled = year <= firstYear
      nextBtn.disabled = year >= thisYear

      // Monday on or before Jan 1 through the Sunday on or after Dec 31
      const jan1 = new Date(year, 0, 1)
      const start = new Date(jan1)
      start.setDate(1 - ((jan1.getDay() + 6) % 7))
      const dec31 = new Date(year, 11, 31)
      const end = new Date(dec31)
      end.setDate(31 + ((7 - dec31.getDay()) % 7))
      const weeks = Math.round((end - start) / (DAY_MS * 7)) + 1

      const days = []
      for (let i = 0; i < weeks * 7; i++) {
        const date = new Date(start)
        date.setDate(start.getDate() + i)
        const key = getLocalDateString(date)
        days.push({
          date,
          key,
          os: dayTotals[key] || 0,
          watch: model.watchTotals[key] || 0,
          isOutside: date.getFullYear() !== year,
          isFuture: key > todayStr,
          isUntracked: !model.firstDay || key < model.firstDay,
          isToday: key === todayStr,
        })
      }
      const counted = days.filter(
        (day) => !day.isOutside && !day.isFuture && !day.isUntracked,
      )
      const maxWatch = Math.max(
        1,
        ...counted.filter((day) => !day.os).map((day) => day.watch),
      )
      // O-free days: level 1 with nothing watched, then three steps by
      // watch time
      const level = (watch) =>
        watch <= 0 ? 1 : 1 + Math.min(3, Math.ceil((watch / maxWatch) * 3))

      const stats = countOFree(
        model,
        jan1,
        year === thisYear ? new Date() : dec31,
      )
      totalEl.innerHTML = ''
      totalEl.append(
        createEl('strong', '', plural(stats.free, 'O-free day')),
        ` in ${year}`,
      )

      scroller.innerHTML = ''
      const grid = createEl('div', 'es-heatmap-grid')
      grid.style.setProperty('--es-weeks', weeks)
      scroller.appendChild(grid)
      ;['Mon', '', 'Wed', '', 'Fri', '', 'Sun'].forEach((label, i) => {
        const weekday = createEl('div', 'es-heatmap-weekday', label)
        weekday.style.gridRow = String(i + 2)
        grid.appendChild(weekday)
      })
      // Label the column holding the 1st of each month
      for (let month = 0; month < 12; month++) {
        const first = new Date(year, month, 1)
        const week = Math.floor(Math.round((first - start) / DAY_MS) / 7)
        const monthLabel = createEl(
          'div',
          'es-heatmap-month',
          first.toLocaleDateString(getLocale(), { month: 'short' }),
        )
        monthLabel.style.gridColumn = String(week + 2)
        grid.appendChild(monthLabel)
      }

      let todayCell = null
      days.forEach((day, i) => {
        const cell = createEl('div', 'es-heatmap-cell')
        cell.style.gridColumn = String(Math.floor(i / 7) + 2)
        cell.style.gridRow = String((i % 7) + 2)
        const watched =
          day.watch > 0 ? `${formatDuration(day.watch)} watched` : 'Nothing watched'
        if (day.isOutside) {
          cell.classList.add('is-outside')
        } else if (day.isFuture) {
          cell.classList.add('is-future')
          cell.title = formatDayLong(day.date)
        } else if (day.isUntracked) {
          cell.classList.add('is-untracked')
          cell.title = `${formatDayLong(day.date)}: before your first logged O`
        } else if (day.os) {
          cell.classList.add('is-o')
          cell.title = `${formatDayLong(day.date)}: ${plural(day.os, 'O')} · ${watched}`
        } else {
          cell.dataset.level = String(level(day.watch))
          cell.title = `${formatDayLong(day.date)}: no O · ${watched}`
        }
        if (!day.isOutside && !day.isFuture && sessionDays.has(day.key)) {
          cell.classList.add('is-clickable')
          cell.title += ' · Show sessions'
          cell.addEventListener('click', () => onPick(day.key))
        }
        if (day.isToday) {
          cell.classList.add('is-today')
          todayCell = cell
        }
        grid.appendChild(cell)
      })

      // On narrow screens, start with today in view (or January for
      // past years)
      scroller.scrollLeft = todayCell
        ? todayCell.offsetLeft - scroller.clientWidth / 2
        : 0

      // Footer: the year's longest O-free run, its O days and the legend
      foot.innerHTML = ''
      const facts = createEl('div', 'es-heatmap-facts')
      const addFact = (label, value, rest) => {
        const fact = createEl('span', 'es-heatmap-fact')
        fact.append(`${label} `, createEl('strong', '', value))
        if (rest) fact.append(rest)
        facts.appendChild(fact)
      }
      if (stats.total > 0) {
        addFact(
          'Longest O-free run',
          plural(stats.longest.days, 'day'),
          stats.longest.days
            ? ` (${formatDayRange(stats.longest.from, stats.longest.to)})`
            : '',
        )
        addFact('O days', String(stats.total - stats.free))
      } else {
        facts.appendChild(createEl('span', 'es-heatmap-fact', `Nothing in ${year}`))
      }
      foot.appendChild(facts)

      const legend = createEl('div', 'es-heatmap-legend')
      legend.appendChild(createEl('i', 'es-heatmap-cell is-o'))
      legend.appendChild(createEl('span', 'es-legend-gap', 'O day'))
      legend.appendChild(createEl('span', '', 'O-free:'))
      for (let l = 1; l <= 4; l++) {
        const swatch = createEl('i', 'es-heatmap-cell')
        swatch.dataset.level = String(l)
        legend.appendChild(swatch)
      }
      legend.appendChild(createEl('span', '', 'more watched'))
      foot.appendChild(legend)
    }
    render()
  }

  // ===== NO NUT NOVEMBER =====
  // A page for each November with an O, watch time or a session in it:
  // how long you lasted, November's numbers, a calendar of the month and
  // what you watched each day.

  // Novembers with something in them, oldest first
  function getNnnYears(model) {
    const years = new Set()
    const addKey = (key) => {
      if (key.slice(5, 7) === '11') years.add(Number(key.slice(0, 4)))
    }
    Object.keys(model.oHistoryCache.dayTotals).forEach(addKey)
    Object.keys(model.watchTotals)
      .filter((key) => model.watchTotals[key] > 0)
      .forEach(addKey)
    model.allSessions.forEach((session) =>
      addKey(getLocalDateString(session.start)),
    )
    return [...years].sort((a, b) => a - b)
  }

  // Time since November 1 by the clock, so the hour the clocks go back at
  // the start of November isn't counted (like NNN Stats): an O at 11:42pm
  // on Nov 2 is 1d 23h 42m in, not 2d 0h 42m
  function nnnClockMs(startMs, t) {
    const shift =
      new Date(t).getTimezoneOffset() - new Date(startMs).getTimezoneOffset()
    return Math.max(0, t - startMs - shift * 60000)
  }

  // How one November went: still going, failed (with its first O) or done
  function nnnResult(model, year) {
    const startMs = new Date(year, 10, 1).getTime()
    const endMs = new Date(year, 11, 1).getTime()
    const firstO =
      model.os.find((o) => o.time >= startMs && o.time < endMs) || null
    const now = Date.now()
    const status = firstO ? 'failed' : now < endMs ? 'going' : 'done'
    const survivedMs = nnnClockMs(
      startMs,
      firstO ? firstO.time : Math.min(now, endMs),
    )
    // Whole days lasted: the days before the first O, or so far
    const lastKey = getLocalDateString(
      new Date(firstO ? firstO.time : Math.min(now, endMs - 1)),
    )
    const lastDay = Number(lastKey.slice(8, 10))
    const days = status === 'done' ? 30 : lastDay - 1
    return { year, startMs, endMs, firstO, status, survivedMs, days }
  }

  const NNN_STATUS = {
    going: { accent: 'var(--es-orange)', pin: '🥜' },
    // Pink, like NNN Stats
    failed: { accent: 'var(--es-pink)', pin: '💦' },
    done: { accent: 'var(--es-amber)', pin: '🏆' },
  }

  // Fills the page; returns the timer's interval, so the panel can stop it
  function createNnnPage(parent, model, year, years, heroSub) {
    const result = nnnResult(model, year)
    const { startMs, endMs, firstO, status } = result
    const nov = (day) => new Date(year, 10, day)
    const todayKey = getTodayDate()
    // Days to count: November 1 up to today, or all 30
    const lastShown =
      todayKey < getLocalDateString(nov(30)) ? parseLocalDate(todayKey) : nov(30)
    const failKey = firstO ? getLocalDateString(new Date(firstO.time)) : null

    heroSub.innerText =
      status === 'going'
        ? `November ${year} · Day ${lastShown.getDate()} of 30, still going`
        : status === 'failed'
          ? `November ${year} · Lasted ${plural(result.days, 'day')}`
          : `November ${year} · Completed 🏆`

    // ----- Timer -----
    const card = createEl('div', `es-card es-timer es-nnn-timer is-${status}`)
    card.style.setProperty('--es-accent', NNN_STATUS[status].accent)
    parent.appendChild(card)
    const failTime = firstO ? new Date(firstO.time) : null
    card.appendChild(
      createEl(
        'div',
        'es-timer-label',
        status === 'going'
          ? 'No Nut November · going'
          : status === 'failed'
            ? `Failed on ${formatDayShort(failTime)} at ${formatClock(failTime)}`
            : 'No Nut November · completed',
      ),
    )
    const units = createEl('div', 'es-timer-units')
    const values = ['days', 'hours', 'minutes', 'seconds'].map((name) => {
      const unit = createEl('div', 'es-timer-unit')
      const value = createEl('div', 'es-timer-value')
      unit.append(value, createEl('div', 'es-timer-name', name))
      units.appendChild(unit)
      return value
    })
    card.appendChild(units)

    // November, with a notch between each day and a pin where it got to
    const progress = createEl('div', 'es-progress')
    const fill = createEl('div', 'es-progress-fill')
    const ticks = createEl('div', 'es-progress-ticks')
    for (let i = 0; i < 30; i++) ticks.appendChild(createEl('span'))
    const pin = createEl('span', 'es-progress-pin', NNN_STATUS[status].pin)
    progress.append(fill, ticks, pin)
    card.appendChild(progress)
    const scale = createEl('div', 'es-progress-scale')
    const percentEl = createEl('span', 'es-progress-percent')
    scale.append(
      createEl('span', '', 'Nov 1'),
      percentEl,
      createEl('span', '', 'Nov 30'),
    )
    card.appendChild(scale)

    if (firstO) {
      const note = createEl('div', 'es-timer-note')
      const item = highlightOf(firstO)
      note.append('First O of the month · ')
      const link = createEl('a', '', item.title)
      openInNewTab(link, item.href)
      note.appendChild(link)
      card.appendChild(note)
    }

    function update() {
      const ms =
        status === 'going'
          ? nnnClockMs(startMs, Date.now())
          : result.survivedMs
      // Completed is 30 whole days, even with the clocks going back
      const parts =
        status === 'done'
          ? { days: 30, hours: 0, minutes: 0, seconds: 0 }
          : splitDuration(ms)
      ;[parts.days, parts.hours, parts.minutes, parts.seconds].forEach(
        (value, i) => (values[i].innerText = String(value).padStart(2, '0')),
      )
      const share = status === 'done' ? 1 : Math.min(1, ms / (30 * DAY_MS))
      fill.style.width = `${share * 100}%`
      pin.style.left = `${share * 100}%`
      percentEl.innerText =
        status === 'done'
          ? 'All 30 days 🏆'
          : `${Math.floor(share * 100)}% of November`
    }
    update()

    // ----- November's numbers -----
    const monthOs = model.os.filter((o) => o.time >= startMs && o.time < endMs)
    const monthSessions = model.sessions.filter(
      (s) => s.startMs >= startMs && s.startMs < endMs,
    )
    const monthEdges = monthSessions.filter((s) => s.isEdge)
    const free = countOFree(model, nov(1), lastShown)
    let watched = 0
    for (let d = 1; d <= lastShown.getDate(); d++) {
      watched += model.watchTotals[getLocalDateString(nov(d))] || 0
    }
    const longestEdge = monthEdges.reduce(
      (a, b) => (!a || b.seconds > a.seconds ? b : a),
      null,
    )

    const grid = createEl('div', 'es-grid')
    createSection(parent, `November ${year}`).appendChild(grid)
    createStatCard(grid, {
      icon: '🥜',
      value: `${result.days} / 30`,
      label: 'Days Lasted',
      sub:
        status === 'going'
          ? 'So far'
          : status === 'failed'
            ? `Until ${formatDayShort(failTime)}`
            : 'The whole month',
      accent: NNN_STATUS[status].accent,
    })
    createStatCard(grid, {
      icon: '💦',
      value: String(monthOs.length),
      label: "O's in November",
      sub: firstO ? `First on ${formatDayShort(failTime)}` : 'None',
      accent: 'var(--es-blue)',
    })
    createStatCard(grid, {
      icon: '📅',
      value: String(free.free),
      label: 'O-free Days',
      sub: `Of ${plural(free.total, 'day')}`,
      accent: 'var(--es-green)',
    })
    createStatCard(grid, {
      icon: '💧',
      value: String(monthEdges.length),
      label: 'Edges',
      sub: longestEdge
        ? `Of ${plural(monthSessions.length, 'session')} · longest ${formatDuration(longestEdge.seconds)}`
        : `Of ${plural(monthSessions.length, 'session')}`,
      accent: 'var(--es-purple)',
    })
    createStatCard(grid, {
      icon: '📺',
      value: formatLongDuration(watched),
      label: 'Watch Time',
      sub: `${formatDuration(watched / lastShown.getDate())} a day on average`,
      accent: 'var(--es-green)',
    })
    if (years.length > 1) {
      const results = years.map((y) => nnnResult(model, y))
      const best = results.reduce((a, b) => (b.days > a.days ? b : a))
      createStatCard(grid, {
        icon: '🏆',
        value: plural(best.days, 'day'),
        label: 'Best November',
        sub: `${best.year}${best.status === 'done' ? ', completed' : ''} · ${results.filter((r) => r.status === 'done').length} of ${plural(results.length, 'November')} completed`,
        accent: 'var(--es-amber)',
      })
    }

    // ----- Calendar and day by day -----
    const daySection = createSection(parent, 'Day by Day')
    let selected =
      todayKey.slice(0, 7) === `${year}-11`
        ? lastShown.getDate()
        : failKey
          ? Number(failKey.slice(8, 10))
          : 30
    const calCard = createEl('div', 'es-card es-chart')
    calCard.style.setProperty('--es-accent', 'var(--es-green)')
    daySection.appendChild(calCard)
    const dayCard = createEl('div', 'es-card es-otd')
    dayCard.style.setProperty('--es-accent', 'var(--es-orange)')
    daySection.appendChild(dayCard)

    function selectDay(day) {
      selected = day
      renderCalendar()
      renderDay()
    }

    function renderCalendar() {
      calCard.innerHTML = ''
      const head = createEl('div', 'es-chart-head')
      const titleWrap = createEl('div')
      titleWrap.appendChild(createEl('h4', 'es-chart-title', 'Watch Calendar'))
      const total = createEl('div', 'es-chart-total')
      total.append(
        createEl('strong', '', formatLongDuration(watched)),
        ' watched in November',
      )
      titleWrap.appendChild(total)
      head.appendChild(titleWrap)
      calCard.appendChild(head)

      const cal = createEl('div', 'es-nnn-cal')
      ;['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].forEach((name) =>
        cal.appendChild(createEl('div', 'es-nnn-cal-weekday', name)),
      )
      const maxWatch = Math.max(
        1,
        ...Array.from(
          { length: 30 },
          (_, i) => model.watchTotals[getLocalDateString(nov(i + 1))] || 0,
        ),
      )
      for (let d = 1; d <= 30; d++) {
        const date = nov(d)
        const key = getLocalDateString(date)
        const watch = model.watchTotals[key] || 0
        const os = model.oHistoryCache.dayTotals[key] || 0
        const cell = createEl('button', 'es-nnn-cal-cell')
        cell.type = 'button'
        if (d === 1) cell.style.gridColumnStart = String(((date.getDay() + 6) % 7) + 1)
        const isFuture = key > todayKey
        cell.dataset.level = String(
          watch > 0 ? Math.min(4, Math.ceil((watch / maxWatch) * 4)) : 0,
        )
        cell.appendChild(createEl('span', 'es-nnn-cal-day', String(d)))
        if (watch > 0) {
          cell.appendChild(createEl('span', 'es-nnn-cal-time', formatDuration(watch)))
        }
        if (os > 0) {
          cell.appendChild(
            createEl('span', 'es-nnn-cal-o', os > 1 ? `💦${os}` : '💦'),
          )
        }
        if (key === failKey) cell.classList.add('is-fail')
        else if (failKey && key > failKey && !isFuture) cell.classList.add('is-after')
        if (key === todayKey) cell.classList.add('is-today')
        if (d === selected) cell.classList.add('is-selected')
        if (isFuture) {
          cell.classList.add('is-future')
          cell.disabled = true
          cell.title = formatDayShort(date)
        } else {
          cell.title =
            `${formatDayShort(date)}: ${watch > 0 ? `${formatDuration(watch)} watched` : 'nothing watched'}` +
            `${os ? ` · ${plural(os, 'O')}` : ''}${key === failKey ? ' · first O of the month' : ''}`
          cell.addEventListener('click', () => selectDay(d))
        }
        cal.appendChild(cell)
      }
      calCard.appendChild(cal)

      const foot = createEl('div', 'es-nnn-cal-foot')
      const facts = createEl('div', 'es-nnn-cal-facts')
      const addFact = (label, value, rest = '') => {
        const fact = createEl('span', 'es-nnn-cal-fact')
        fact.append(`${label} `, createEl('strong', '', value), rest)
        facts.appendChild(fact)
      }
      let busiest = null
      for (let d = 1; d <= lastShown.getDate(); d++) {
        const watch = model.watchTotals[getLocalDateString(nov(d))] || 0
        if (watch > 0 && (!busiest || watch > busiest.watch)) busiest = { d, watch }
      }
      if (busiest) {
        addFact('Most watched', formatDuration(busiest.watch), ` on Nov ${busiest.d}`)
      }
      addFact(
        'Longest O-free run',
        plural(free.longest.days, 'day'),
        free.longest.days ? ` (${formatDayRange(free.longest.from, free.longest.to)})` : '',
      )
      foot.appendChild(facts)
      const legend = createEl('div', 'es-nnn-cal-legend')
      legend.appendChild(createEl('span', '', 'Less'))
      for (let level = 0; level <= 4; level++) {
        const swatch = createEl('i', 'es-nnn-swatch')
        swatch.dataset.level = String(level)
        legend.appendChild(swatch)
      }
      legend.appendChild(createEl('span', '', 'More'))
      foot.appendChild(legend)
      calCard.appendChild(foot)
    }

    function renderDay() {
      dayCard.innerHTML = ''
      const date = nov(selected)
      const key = getLocalDateString(date)
      const dayStart = date.getTime()
      const dayEnd = nov(selected + 1).getTime()

      const head = createEl('div', 'es-otd-head')
      const dateWrap = createEl('div')
      dateWrap.appendChild(
        createEl(
          'div',
          'es-otd-date',
          date.toLocaleDateString(getLocale(), { month: 'long', day: 'numeric' }),
        ),
      )
      dateWrap.appendChild(
        createEl(
          'div',
          'es-otd-weekday',
          `${date.toLocaleDateString(getLocale(), { weekday: 'long' })} · Day ${selected} of 30`,
        ),
      )
      head.appendChild(dateWrap)
      const pager = createEl('div', 'es-pager')
      const prev = createEl('button', 'es-btn es-btn-icon', '‹')
      prev.title = 'Previous day'
      prev.disabled = selected <= 1
      prev.addEventListener('click', () => selectDay(selected - 1))
      const next = createEl('button', 'es-btn es-btn-icon', '›')
      next.title = 'Next day'
      next.disabled = selected >= lastShown.getDate()
      next.addEventListener('click', () => selectDay(selected + 1))
      pager.append(prev, next)
      head.appendChild(pager)
      dayCard.appendChild(head)

      // What was watched: each viewing that started that day, then O's on
      // scenes with no viewing that day (played elsewhere) and on images
      const items = []
      const sceneIds = new Set()
      model.allSessions.forEach((session) =>
        session.viewings.forEach((viewing) => {
          if (viewing.firstMs < dayStart || viewing.firstMs >= dayEnd) return
          sceneIds.add(viewing.sceneId)
          items.push({
            scene: model.scenes.find((s) => String(s.id) === viewing.sceneId),
            sceneId: viewing.sceneId,
            time: new Date(viewing.firstMs),
            seconds: viewing.seconds,
            os: viewing.os,
          })
        }),
      )
      ;(model.oHistoryCache.dayMap.get(key) || []).forEach(({ scene, time }) => {
        if (sceneIds.has(String(scene.id))) return
        items.push({ scene, sceneId: String(scene.id), time, seconds: 0, os: 1 })
      })
      ;(model.oHistoryCache.imageDayMap.get(key) || []).forEach(({ image, time }) =>
        items.push({ image, time, os: 1 }),
      )
      items.sort((a, b) => a.time - b.time)

      const listHead = createEl('div', 'es-panel-head')
      const listTitle = createEl('h5', 'es-panel-title', 'Videos Watched')
      listTitle.appendChild(createEl('span', 'es-count', String(items.length)))
      listHead.appendChild(listTitle)
      dayCard.appendChild(listHead)
      const list = createEl(
        'div',
        items.length > 5 ? 'es-videos is-collapsed' : 'es-videos',
      )
      if (items.length === 0) {
        list.appendChild(createEl('div', 'es-empty', 'Nothing watched on this day'))
      }
      items.forEach(({ scene, image, sceneId, time, seconds, os }) => {
        const item = scene || image ? highlightOf({ scene, image }) : null
        const row = createEl('a', os > 0 ? 'es-video has-o' : 'es-video')
        if (item) openInNewTab(row, item.href)
        const thumb = createEl('img', image ? 'is-image' : '')
        thumb.src = item?.cover || ''
        thumb.loading = 'lazy'
        thumb.alt = ''
        row.appendChild(thumb)
        const info = createEl('div', 'es-video-info')
        info.appendChild(
          createEl('div', 'es-video-title', item?.title || `Deleted scene ${sceneId}`),
        )
        info.appendChild(
          createEl(
            'div',
            'es-video-meta',
            image
              ? `${formatClock(time)} · Image`
              : model.showWatchedTime && seconds > 0
                ? `${formatClock(time)} · ${formatDuration(seconds)} watched`
                : formatClock(time),
          ),
        )
        row.appendChild(info)
        if (os > 0) {
          row.appendChild(
            createEl('span', 'es-video-emoji', os > 1 ? `💦 ${os}×` : '💦'),
          )
        }
        list.appendChild(row)
      })
      dayCard.appendChild(list)

      // The day's sessions, first to last, like in Sessions
      const daySessions = model.sessions.filter(
        (s) => s.startMs >= dayStart && s.startMs < dayEnd,
      )
      if (daySessions.length > 0) {
        const sessionsHead = createEl('div', 'es-panel-head es-nnn-sessions-head')
        const sessionsTitle = createEl('h5', 'es-panel-title', 'Sessions')
        sessionsTitle.appendChild(
          createEl('span', 'es-count', String(daySessions.length)),
        )
        sessionsHead.appendChild(sessionsTitle)
        dayCard.appendChild(sessionsHead)
        const sessionList = createEl('div', 'es-session-list')
        const { addRow } = createSessionRows(model)
        daySessions.forEach((session) => addRow(session, sessionList))
        dayCard.appendChild(sessionList)
      }

      // The day's numbers along the bottom
      const stats = createEl('div', 'es-otd-stats')
      const addStat = (value, label, accent) => {
        const stat = createEl('div', 'es-otd-stat')
        stat.style.setProperty('--es-accent', accent)
        stat.append(
          createEl('div', 'es-otd-stat-value', value),
          createEl('div', 'es-otd-stat-label', label),
        )
        stats.appendChild(stat)
      }
      addStat(
        String(model.oHistoryCache.dayTotals[key] || 0),
        "O's",
        'var(--es-blue)',
      )
      addStat(
        formatDuration(model.watchTotals[key] || 0),
        'Watch Time',
        'var(--es-green)',
      )
      addStat(
        String(new Set(items.filter((i) => i.sceneId).map((i) => i.sceneId)).size),
        'Videos',
        'var(--es-amber)',
      )
      addStat(String(daySessions.length), 'Sessions', 'var(--es-purple)')
      addStat(
        String(daySessions.filter((s) => s.isEdge).length),
        'Edges',
        'var(--es-pink)',
      )
      dayCard.appendChild(stats)
    }

    renderCalendar()
    renderDay()
    return status === 'going' ? setInterval(update, 1000) : null
  }

  // ===== SESSIONS LIST =====
  // Session rows, shared by the Sessions list and November's Day by Day:
  // a slim row for a session with one video, otherwise a row that opens to
  // its videos. rows maps each session's id to { wrap, setOpen }.
  function createSessionRows(model) {
    const scenesById = new Map(model.scenes.map((scene) => [scene.id, scene]))
    const rows = new Map()

    function videoItem({ scene, image, sceneId, seconds, os, time, again }) {
      const item = scene || image ? highlightOf({ scene, image }) : null
      const row = createEl('a', os > 0 ? 'es-video has-o' : 'es-video')
      if (item) openInNewTab(row, item.href)
      const thumbnail = createEl('img', image ? 'is-image' : '')
      thumbnail.src = item?.cover || ''
      thumbnail.loading = 'lazy'
      thumbnail.alt = ''
      row.appendChild(thumbnail)
      const info = createEl('div', 'es-video-info')
      info.appendChild(
        createEl('div', 'es-video-title', item?.title || `Deleted scene ${sceneId}`),
      )
      info.appendChild(
        createEl(
          'div',
          'es-video-meta',
          image
            ? `${formatClock(time)} · Image`
            : !model.showWatchedTime
              ? `${formatClock(time)}${again ? ' · again' : ''}`
              : `${formatClock(time)} · ${seconds > 0 ? `${formatDuration(seconds)} watched` : 'O only'}${again ? ' · again' : ''}`,
        ),
      )
      row.appendChild(info)
      if (os > 0) {
        row.appendChild(
          createEl('span', 'es-video-emoji', os > 1 ? `💦 ${os}×` : '💦'),
        )
      }
      return row
    }

    // A session's tint and tag: an edge's tag, or 💦 (with 2×, 3× … for
    // more than one)
    const tintOf = (isEdge) => (isEdge ? 'is-edge' : 'has-o')
    const oMark = (isEdge, os) =>
      isEdge
        ? createEl('span', 'es-tag is-edge', 'Edge')
        : createEl('span', 'es-session-o', os > 1 ? `💦 ${os}×` : '💦')

    function addStat(stats, value, text) {
      const stat = createEl('span')
      stat.append(createEl('strong', '', value), ` ${text}`)
      stats.appendChild(stat)
    }

    // One video and nothing else: a slim row linking straight to it
    function isCompact(session) {
      return session.videos.size === 1 && session.os.every((event) => !event.image)
    }

    function addCompactRow(session, container) {
      const wrap = createEl(
        'div',
        `es-session-wrap is-compact ${tintOf(session.isEdge)}`,
      )
      const sceneId = [...session.videos.keys()][0]
      const scene = scenesById.get(sceneId)
      const item = scene ? highlightOf({ scene }) : null
      const row = createEl('a', 'es-session is-compact')
      if (item) openInNewTab(row, item.href)

      row.appendChild(
        createEl('span', 'es-session-time', formatClockRange(session.start, session.end)),
      )
      const thumb = createEl('img', 'es-session-thumb')
      thumb.src = item?.cover || `/scene/${sceneId}/screenshot`
      thumb.loading = 'lazy'
      thumb.alt = ''
      row.appendChild(thumb)
      row.appendChild(
        createEl('span', 'es-session-title', item?.title || `Deleted scene ${sceneId}`),
      )
      if (model.showWatchedTime) {
        row.appendChild(
          createEl('span', 'es-session-watched', formatDuration(session.seconds)),
        )
      }
      const os = session.os.length
      row.appendChild(oMark(session.isEdge, os))
      row.title =
        `${session.isEdge ? 'Edge: ' : ''}${item?.title || 'Deleted scene'}, ${plural(os, 'O')}, ` +
        `${model.showWatchedTime ? `${formatDuration(session.seconds)} watched ` : ''}` +
        `between ${formatClockRange(session.start, session.end)}`

      wrap.appendChild(row)
      container.appendChild(wrap)
      rows.set(session.id, { wrap, setOpen() {} })
    }

    function addRow(session, container) {
      if (isCompact(session)) {
        addCompactRow(session, container)
        return
      }
      const wrap = createEl('div', `es-session-wrap ${tintOf(session.isEdge)}`)
      const row = createEl('button', 'es-session')
      row.type = 'button'

      // Already under its day, so just the times
      row.appendChild(
        createEl(
          'div',
          'es-session-when es-session-time',
          formatClockRange(session.start, session.end),
        ),
      )

      const stats = createEl('div', 'es-session-stats')
      addStat(stats, formatDuration(session.seconds), 'watched')
      const videoCount = session.videos.size
      addStat(stats, String(videoCount), videoCount === 1 ? 'video' : 'videos')
      row.appendChild(stats)

      // Up to four thumbnails, then how many more
      const thumbs = createEl('div', 'es-session-thumbs')
      const sceneIds = [...session.videos.keys()]
      sceneIds.slice(0, 4).forEach((id) => {
        const thumb = createEl('img')
        thumb.src = scenesById.get(id)?.paths.screenshot || `/scene/${id}/screenshot`
        thumb.loading = 'lazy'
        thumb.alt = ''
        thumbs.appendChild(thumb)
      })
      if (sceneIds.length > 4) {
        thumbs.appendChild(
          createEl('span', 'es-session-extra', `+${sceneIds.length - 4}`),
        )
      }
      row.appendChild(thumbs)
      const os = session.os.length
      row.appendChild(oMark(session.isEdge, os))
      row.appendChild(createEl('span', 'es-session-chevron', '▾'))

      // Every viewing (and image O) in the order watched; filled in when
      // opened
      const detail = createEl('div', 'es-videos es-session-detail')
      detail.hidden = true
      function fillDetail() {
        if (detail.children.length > 0) return
        const items = session.viewings.map((viewing) => ({
          scene: scenesById.get(viewing.sceneId),
          sceneId: viewing.sceneId,
          seconds: viewing.seconds,
          os: viewing.os,
          time: new Date(viewing.firstMs),
          again: viewing.again,
        }))
        session.os
          .filter((event) => event.image)
          .forEach((event) =>
            items.push({ image: event.image, os: 1, time: event.time }),
          )
        items
          .sort((a, b) => a.time - b.time)
          .forEach((item) => detail.appendChild(videoItem(item)))
      }

      function setOpen(open) {
        if (open) fillDetail()
        detail.hidden = !open
        wrap.classList.toggle('is-open', open)
        row.setAttribute('aria-expanded', String(open))
      }
      row.addEventListener('click', () => setOpen(detail.hidden))
      row.setAttribute('aria-expanded', 'false')
      row.title = `${session.isEdge ? 'Edge: ' : ''}${plural(videoCount, 'video')}, ${plural(os, 'O')}, ${formatDuration(session.seconds)} watched between ${formatClockRange(session.start, session.end)}`

      wrap.append(row, detail)
      container.appendChild(wrap)
      rows.set(session.id, { wrap, setOpen })
    }

    return { addRow, addStat, tintOf, oMark, isCompact, rows }
  }

  // O Stats' Sessions list, newest first, grouped by day, a week of days at
  // a time. A session with just one video is a slim row linking to it.
  // Sessions with no O are edges: tagged and tinted, and Edges Only shows
  // just those (remembered in this browser). Returns { openDay } for the
  // calendar.
  const EDGES_ONLY_KEY = 'edgestats_edges_only'

  function createSessionsSection(section, model) {
    const { sessions } = model

    const card = createEl('div', 'es-card es-chart es-sessions')
    card.style.setProperty('--es-accent', 'var(--es-green)')
    section.appendChild(card)

    const head = createEl('div', 'es-chart-head')
    const titleWrap = createEl('div')
    titleWrap.appendChild(createEl('h4', 'es-chart-title', 'Recent Sessions'))
    const totalEl = createEl('div', 'es-chart-total')
    titleWrap.appendChild(totalEl)
    head.appendChild(titleWrap)
    card.appendChild(head)

    if (sessions.length === 0) {
      card.appendChild(
        createEl(
          'div',
          'es-empty',
          "No sessions yet. They're recorded automatically from now on, whenever you watch in Stash's player.",
        ),
      )
      return { openDay() {} }
    }

    const edges = sessions.filter((session) => session.isEdge)
    const average =
      edges.length > 0
        ? edges.reduce((sum, s) => sum + s.seconds, 0) / edges.length
        : 0
    totalEl.append(
      createEl('strong', '', String(edges.length)),
      ` edge${edges.length === 1 ? '' : 's'} of ${plural(sessions.length, 'session')}`,
      ...(edges.length
        ? [' · ', createEl('strong', '', formatDuration(average)), ' per edge on average']
        : []),
    )

    // Edges Only, remembered in this browser
    let edgesOnly = loadLayoutChoice(EDGES_ONLY_KEY)
    const toggle = createEl('button', 'es-btn es-toggle', 'Edges only')
    toggle.type = 'button'
    head.appendChild(toggle)

    const list = createEl('div', 'es-session-list')
    card.appendChild(list)
    const more = createEl('button', 'es-btn es-session-more', 'Show more')
    more.type = 'button'
    card.appendChild(more)

    let days = []
    let shown = 0
    const dayRows = new Map()

    const { addRow, addStat, tintOf, oMark, isCompact, rows } =
      createSessionRows(model)

    // A day: its totals, opening to its sessions (made when first opened)
    function addDay(day) {
      const os = day.sessions.reduce((sum, s) => sum + s.os.length, 0)
      const edgeCount = day.sessions.filter((s) => s.isEdge).length
      const seconds = day.sessions.reduce((sum, s) => sum + s.seconds, 0)
      const allEdges = os === 0

      const wrap = createEl('div', `es-day-wrap ${tintOf(allEdges)}`)
      const row = createEl('button', 'es-day')
      row.type = 'button'
      row.appendChild(createEl('div', 'es-session-day', formatSessionDay(day.date)))

      const stats = createEl('div', 'es-session-stats')
      const count = day.sessions.length
      addStat(stats, String(count), count === 1 ? 'session' : 'sessions')
      addStat(stats, formatDuration(seconds), 'watched')
      if (edgeCount > 0 && !allEdges) {
        addStat(stats, String(edgeCount), edgeCount === 1 ? 'edge' : 'edges')
      }
      row.appendChild(stats)
      row.appendChild(oMark(allEdges, os))
      row.appendChild(createEl('span', 'es-session-chevron', '▾'))

      const inner = createEl('div', 'es-day-sessions')
      inner.hidden = true
      function setOpen(open) {
        if (open && inner.children.length === 0) {
          day.sessions.forEach((session) => addRow(session, inner))
        }
        inner.hidden = !open
        wrap.classList.toggle('is-open', open)
        row.setAttribute('aria-expanded', String(open))
      }
      row.addEventListener('click', () => setOpen(inner.hidden))
      row.setAttribute('aria-expanded', 'false')

      wrap.append(row, inner)
      list.appendChild(wrap)
      dayRows.set(day.key, { wrap, setOpen })
    }

    function showMore() {
      days.slice(shown, shown + SESSION_DAYS_PER_PAGE).forEach(addDay)
      shown = Math.min(days.length, shown + SESSION_DAYS_PER_PAGE)
      more.style.display = shown >= days.length ? 'none' : ''
    }
    more.addEventListener('click', showMore)

    function reset() {
      toggle.setAttribute('aria-pressed', String(edgesOnly))
      list.innerHTML = ''
      rows.clear()
      dayRows.clear()
      shown = 0
      // Newest day first, and newest session first within it
      days = []
      sessions
        .slice()
        .reverse()
        .filter((session) => !edgesOnly || session.isEdge)
        .forEach((session) => {
          const key = getLocalDateString(session.start)
          const last = days[days.length - 1]
          if (last && last.key === key) last.sessions.push(session)
          else days.push({ key, date: session.start, sessions: [session] })
        })
      if (days.length === 0) {
        list.appendChild(createEl('div', 'es-empty', 'No edges yet'))
      }
      showMore()
      if (days.length > 0) dayRows.get(days[0].key).setOpen(true)
    }
    toggle.addEventListener('click', () => {
      edgesOnly = !edgesOnly
      saveLayoutChoice(EDGES_ONLY_KEY, edgesOnly)
      reset()
    })
    reset()

    return {
      // From the calendar: the day shown, opened and scrolled to, with its
      // first full session opened
      openDay(dayKey) {
        if (edgesOnly && !days.some((day) => day.key === dayKey)) {
          edgesOnly = false
          saveLayoutChoice(EDGES_ONLY_KEY, false)
          reset()
        }
        const index = days.findIndex((day) => day.key === dayKey)
        if (index === -1) return
        while (shown <= index) showMore()
        const dayRow = dayRows.get(dayKey)
        dayRow.setOpen(true)
        // Newest first, so the day's first session is its last one here
        const first = days[index].sessions
          .slice()
          .reverse()
          .find((session) => !isCompact(session))
        if (first) rows.get(first.id).setOpen(true)
        dayRow.wrap.scrollIntoView({ behavior: 'smooth', block: 'center' })
      },
    }
  }
})()
