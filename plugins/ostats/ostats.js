;(function () {
  // Reloading plugins in Stash runs this again without reloading the page.
  // The newest copy takes over, so the old one doesn't count watch time or
  // save image O's a second time.
  const instanceId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`
  window.ostatsInstance = instanceId
  const isCurrentInstance = () => window.ostatsInstance === instanceId

  // ===== UTILITY FUNCTIONS =====

  // Extra console output for troubleshooting; turn on by running
  // localStorage.setItem('ostats_debug', '1') in the browser console
  const DEBUG = (() => {
    try {
      return localStorage.getItem('ostats_debug') === '1'
    } catch (e) {
      return false
    }
  })()
  function debugLog(...args) {
    if (DEBUG) console.log('[OStats]', ...args)
  }

  // GraphQL API call function
  async function callGQL(options) {
    const response = await fetch('/graphql', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        query: options.query,
        variables: options.variables || {},
      }),
    })

    if (!response.ok) {
      throw new Error(`GraphQL request failed: ${response.statusText}`)
    }

    const result = await response.json()
    if (result.errors) {
      console.error('[OStats] GraphQL errors:', result.errors)
      throw new Error(result.errors[0]?.message || 'GraphQL query failed')
    }

    return result.data
  }

  // ===== PLUGIN SETTINGS =====
  // Settings are defined in ostats.yml and saved by Stash. Stash lists them
  // sorted by key, so the keys are numbered (01_hideTopStats, 06a_...) to
  // keep them in page order; the number is stripped off here.
  async function getPluginSettings() {
    try {
      const data = await callGQL({
        query: 'query { configuration { plugins } }',
      })
      const saved = data.configuration?.plugins?.ostats || {}
      const settings = {}
      Object.keys(saved).forEach((key) => {
        settings[key.replace(/^\d+[a-z]*_/, '')] = saved[key]
      })
      return settings
    } catch (e) {
      console.warn('[OStats] Failed to load plugin settings:', e)
      return {}
    }
  }

  // ===== LAYOUT CHOICES =====
  // Toggles on the page itself (side by side, list expanded) are remembered
  // in this browser rather than saved as plugin settings.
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

  // ===== SCENE DATA =====
  // Only scenes with an O or some play time matter to the stats, so the
  // rest of the library isn't downloaded.
  const ACTIVE_SCENES_FILTER = `{
    o_counter: { value: 0, modifier: GREATER_THAN }
    OR: {
      play_count: { value: 0, modifier: GREATER_THAN }
      OR: { play_duration: { value: 0, modifier: GREATER_THAN } }
    }
  }`

  // Remove data left behind by the old "Use cache" option and the old
  // cross-tab watch time syncing.
  try {
    ;[
      'ostats_scenes_core_v1',
      'ostats_scenes_full_v1',
      'ostats_use_cache',
      'ostats_watch_data_sync',
      'ostats_save_lock',
    ].forEach((key) => localStorage.removeItem(key))
  } catch (e) {}

  function sanitizeScene(scene) {
    return {
      id: scene.id,
      title: scene.title || null,
      o_counter: scene.o_counter || 0,
      o_history: Array.isArray(scene.o_history) ? scene.o_history : [],
      play_duration: scene.play_duration || 0,
      last_played_at: scene.last_played_at || null,
      play_count: scene.play_count || 0,
      play_history: [],
      performers: (scene.performers || []).map(({ id, name, image_path }) => ({
        id,
        name,
        image_path,
      })),
      tags: (scene.tags || []).map(({ id, name }) => ({ id, name })),
      studio: scene.studio
        ? { id: scene.studio.id, name: scene.studio.name }
        : null,
      files: [
        {
          basename: scene.files?.[0]?.basename || '',
          duration: scene.files?.[0]?.duration || 0,
        },
      ],
      paths: { screenshot: scene.paths?.screenshot || '' },
    }
  }

  // Scenes for the stats, without play history (fast)
  async function getScenesWithOHistory() {
    const data = await callGQL({
      query: `query {
        findScenes(scene_filter: ${ACTIVE_SCENES_FILTER}, filter: { per_page: -1 }) {
          scenes {
            id
            title
            o_counter
            o_history
            play_duration
            last_played_at
            play_count
            performers { id name image_path }
            tags { id name }
            studio { id name }
            files { basename duration }
            paths { screenshot }
          }
        }
      }`,
    })
    return (data.findScenes?.scenes || []).map(sanitizeScene)
  }

  // Adds play history to the scenes from getScenesWithOHistory. Only IDs
  // and timestamps are downloaded, for scenes that have been played.
  async function addPlayHistory(scenes) {
    const data = await callGQL({
      query: `query {
        findScenes(
          scene_filter: { play_count: { value: 0, modifier: GREATER_THAN } }
          filter: { per_page: -1 }
        ) {
          scenes { id play_history }
        }
      }`,
    })
    const historyById = new Map(
      (data.findScenes?.scenes || []).map((scene) => [
        scene.id,
        scene.play_history || [],
      ]),
    )
    scenes.forEach((scene) => {
      scene.play_history = historyById.get(scene.id) || []
    })
    return scenes
  }

  // Images with an O, for the image O stats. A failure only leaves them
  // out.
  async function getImagesWithOs() {
    try {
      const data = await callGQL({
        query: `query {
          findImages(
            image_filter: { o_counter: { value: 0, modifier: GREATER_THAN } }
            filter: { per_page: -1 }
          ) {
            images {
              id
              title
              o_counter
              files { basename }
              paths { thumbnail }
            }
          }
        }`,
      })
      return (data.findImages?.images || []).map((image) => ({
        id: image.id,
        title: image.title || null,
        o_counter: image.o_counter || 0,
        files: [{ basename: image.files?.[0]?.basename || '' }],
        paths: { thumbnail: image.paths?.thumbnail || '' },
      }))
    } catch (e) {
      console.error('[OStats] Failed to load images:', e)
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

  // ===== PAGE CHANGES =====
  // Stash is a single-page app, so pages change without a reload. One
  // watcher, run at most every 100ms, handles every page O Stats cares
  // about: the stats page and the scene player. (A timer rather than
  // requestAnimationFrame, which doesn't run in background tabs.)
  const pageHandlers = []
  let pageCheckQueued = false

  function onPageChange(handler) {
    pageHandlers.push(handler)
    queuePageCheck()
  }

  function queuePageCheck() {
    if (pageCheckQueued) return
    pageCheckQueued = true
    setTimeout(() => {
      pageCheckQueued = false
      pageHandlers.forEach((handler) => handler(window.location.pathname))
    }, 100)
  }

  // Stash's own navigation event, plus the browser's back/forward
  window.PluginApi?.Event?.addEventListener?.('stash:location', queuePageCheck)
  window.addEventListener('popstate', queuePageCheck)
  // Page content (like the scene player or the stats page) can appear a
  // moment after the address changes
  new MutationObserver(queuePageCheck).observe(document.body, {
    childList: true,
    subtree: true,
  })

  // ===== WATCH TIME TRACKING =====
  // Counts how long the main scene player actually plays. Time comes from
  // the player's own progress, so pauses, buffering, seeking and a computer
  // sleeping mid-video aren't counted. Seconds are collected here and sent
  // every minute, and whenever playback stops or the page is left; the
  // server adds them to the day's total (osaver.py).
  //
  // What played when is saved too, as playback stretches: one scene played
  // with no break longer than a minute, with its start, end and the time
  // actually watched. Sessions are worked out from them. Each stretch has
  // an id, so saving it again as it grows (or after a failed save) just
  // updates it.
  //
  // A video's first 30 seconds are held, and dropped if another video
  // starts before then, unless Stash counts it as played (or it gets an O)
  // first. That keeps out videos that start on their own after another
  // ends, or that are clicked through. Everything else that plays is
  // saved; sessions only use the ones Stash counted as watched (see
  // buildSessions).

  const SAVE_INTERVAL_MS = 60000
  const STRETCH_BREAK_MS = 60000

  let pendingSeconds = 0 // watched but not saved yet
  let pendingDay = null // the day those seconds belong to
  let currentStretch = null // the stretch playing now
  const unsavedStretches = new Map() // id -> stretch, changed since saved

  function getPlayingSceneId() {
    return /^\/scenes\/(\d+)/.exec(window.location.pathname)?.[1] || null
  }

  // The scene the player is actually playing, from its stream address
  // (/scene/606/stream...). When a video ends and the next one starts, the
  // page moves on a moment before the player does, so the page's scene
  // would get the last second of the old video.
  function getVideoSceneId(video) {
    return (
      /\/scene\/(\d+)\/stream/.exec(video.currentSrc || '')?.[1] ||
      getPlayingSceneId()
    )
  }

  const MIN_SAVED_SECONDS = 30
  let visitSceneId = null // the video playing now
  let visitSaving = false // past its first 30 seconds, or counted
  let heldSeconds = 0
  const heldStretches = new Map()
  const countedScenes = new Set() // counted by Stash before playing here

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
    // So a reload carries on saving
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

  // The stretch playing now is remembered in this tab (sessionStorage), so
  // reloading the page carries on with it instead of starting a new one
  const STRETCH_KEY = 'ostats_current_stretch'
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
    if (!sceneId) return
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
    // Every few seconds is plenty to carry on after a reload
    if (isNew || now - stretchRememberedAt > 5000) {
      rememberStretch(currentStretch)
      stretchRememberedAt = now
    }
    return currentStretch
  }

  function getTodayDate() {
    return getLocalDateString(new Date())
  }

  function isOnScenePage() {
    return /^\/scenes\/\d+/.test(window.location.pathname)
  }

  // Stash's main scene player, not previews or other plugins' videos
  function isMainScenePlayer(videoElement) {
    return !!videoElement?.closest('.scene-player-container')
  }

  function runPluginOperation(args, { keepalive = false } = {}) {
    return fetch('/graphql', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // keepalive lets the request finish while the page is closing
      keepalive,
      body: JSON.stringify({
        query: `mutation ($args: Map) {
          runPluginOperation(plugin_id: "ostats", args: $args)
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
    // Up to date for a reload, which saves first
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
        console.error('[OStats] Failed to save watch time:', err)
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
    if (video.dataset.ostatsTracking === instanceId) return
    video.dataset.ostatsTracking = instanceId
    debugLog('Tracking scene player')

    let lastMediaTime = video.currentTime
    let lastClockTime = performance.now()

    function resetBaseline() {
      lastMediaTime = video.currentTime
      lastClockTime = performance.now()
    }

    video.addEventListener('timeupdate', () => {
      if (!isCurrentInstance()) return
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
    const onScenePage = isOnScenePage()
    // Left a scene page: save what was watched there
    if (wasOnScenePage && !onScenePage) saveWatchTime()
    wasOnScenePage = onScenePage
    if (!onScenePage) return

    const video = document.querySelector('.scene-player-container video')
    if (isMainScenePlayer(video)) trackPlayer(video)
  })

  setInterval(saveWatchTime, SAVE_INTERVAL_MS)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden')
      saveWatchTime({ keepalive: true })
  })
  window.addEventListener('pagehide', () => saveWatchTime({ keepalive: true }))

  // ===== IMAGE O TRACKING =====
  // Stash keeps the time of each O on a scene, but only a count for images,
  // so O Stats saves the time of each image O itself (osaver.py). Stash's
  // own requests that change an image's O count are watched, so the O
  // button works the same on the image page, in the lightbox or anywhere
  // else. Each change is saved once Stash confirms it.
  const IMAGE_O_MUTATION = /\bimage(Increment|Decrement|Reset)O\b/
  const IMAGE_O_ACTIONS = {
    Increment: 'add',
    Decrement: 'remove',
    Reset: 'reset',
  }
  const IMAGE_O_RETRY_MS = 5000

  // Changes are saved one at a time in click order, so a quick add then
  // remove can't be saved the other way round. Each click takes its place
  // in line straight away and is sent once Stash confirms it; one Stash
  // turns down is dropped. A failed save is retried and holds back the
  // ones after it.
  const pendingImageOs = []
  let sendingImageOs = false

  function queueImageO(imageId, action, time) {
    const change = { image_id: String(imageId), action, time, confirmed: false }
    pendingImageOs.push(change)
    return {
      confirm() {
        debugLog(`Image ${imageId}: ${action} O confirmed by Stash`)
        change.confirmed = true
        sendImageOs()
      },
      drop(reason) {
        console.warn(
          `[OStats] Image ${imageId}: ${action} O not saved:`,
          reason,
        )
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
        const count = await runPluginOperation({ mode: 'image_o', ...change })
        pendingImageOs.shift()
        debugLog(
          `Image ${change.image_id}: ${change.action} O (${count} saved)`,
        )
      }
    } catch (err) {
      console.error('[OStats] Failed to save image O, retrying:', err)
      setTimeout(sendImageOs, IMAGE_O_RETRY_MS)
    } finally {
      sendingImageOs = false
    }
  }

  // Stash counting a play of (or an O on) a scene; until then a video's
  // first 30 seconds are held (see Watch Time Tracking)
  const SCENE_COUNTED_MUTATION =
    /\bscene(AddPlay|IncrementPlayCount|AddO|IncrementO)\b/

  const originalFetch = window.fetch
  window.fetch = function (input, init) {
    const request = originalFetch.apply(this, arguments)
    // The newest copy (wrapping this one) handles it
    if (!isCurrentInstance()) return request
    try {
      const body = typeof init?.body === 'string' ? init.body : ''
      if (body.includes('scene') && SCENE_COUNTED_MUTATION.test(body)) {
        const sceneId = String(JSON.parse(body).variables?.id || '')
        if (sceneId) {
          request
            .then((response) => {
              if (response.ok) countScene(sceneId)
            })
            .catch(() => {})
        }
      }
      const match = body.includes('image') && IMAGE_O_MUTATION.exec(body)
      if (match) {
        const { variables } = JSON.parse(body)
        const action = IMAGE_O_ACTIONS[match[1]]
        // The time of the click, not of Stash's reply
        const time = new Date().toISOString()
        debugLog(`Image ${variables?.id}: ${action} O clicked`)
        if (variables?.id) {
          const change = queueImageO(variables.id, action, time)
          request
            .then(async (response) => {
              if (!response.ok) {
                change.drop(`Stash replied ${response.status}`)
                return
              }
              // Stash only reports a failed change inside the reply. If
              // the reply can't be read (another script on the page may
              // have read it first), Stash's OK is enough.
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

  // The stats page reads the data file directly; it is served as a plugin
  // asset. Until the first save after updating, there is only the older
  // watch_data.json, which holds the watch time alone.
  async function loadOData() {
    try {
      for (const file of ['odata.json', 'watch_data.json']) {
        const response = await fetch(
          `/plugin/ostats/assets/${file}?t=${Date.now()}`,
          { cache: 'no-store' },
        )
        if (response.status === 404) continue
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const data = await response.json()
        return file === 'odata.json'
          ? {
              watchTime: data.watch_time || {},
              imageOHistory: data.image_o_history || {},
              playback: Array.isArray(data.playback) ? data.playback : [],
              libraryGrowth: data.library_growth || null,
            }
          : { watchTime: data, imageOHistory: {}, playback: [] }
      }
    } catch (e) {
      console.error('[OStats] Failed to load O Stats data:', e)
    }
    return { watchTime: {}, imageOHistory: {}, playback: [] }
  }

  // ===== UI BUILDING BLOCKS =====
  // Styles live in ostats.css; elements only get classes here.
  function createEl(tag, className, text) {
    const node = document.createElement(tag)
    if (className) node.className = className
    if (text !== undefined && text !== null) node.innerText = text
    return node
  }

  // Section with a small uppercase heading. Returns the section element.
  function createSection(parent, title, note) {
    const section = createEl('section', 'os-section')
    const head = createEl('div', 'os-section-head')
    head.appendChild(createEl('h3', 'os-section-title', title))
    if (note) head.appendChild(createEl('span', 'os-section-note', note))
    section.appendChild(head)
    parent.appendChild(section)
    return section
  }

  // Link that opens in a new tab, like the On This Day markers and list
  function openInNewTab(link, href) {
    link.href = href
    link.target = '_blank'
    link.rel = 'noopener noreferrer'
  }

  // Stat card: icon chip, big value, label and an optional sub line.
  // Returns the sub line element so callers can add links to it.
  function createStatCard(
    container,
    { icon, value, label, sub, accent, tooltip, href },
  ) {
    const card = createEl(href ? 'a' : 'div', 'os-card os-stat')
    if (href) openInNewTab(card, href)
    if (accent) card.style.setProperty('--os-accent', accent)
    if (tooltip) card.title = tooltip

    if (icon) card.appendChild(createEl('div', 'os-stat-icon', icon))
    card.appendChild(createEl('div', 'os-stat-value', value))
    card.appendChild(createEl('div', 'os-stat-label', label))
    const subEl = createEl('div', 'os-stat-sub', sub || '')
    if (!sub) subEl.style.display = 'none'
    card.appendChild(subEl)

    container.appendChild(card)
    return subEl
  }

  // Highlight card: cover image with the value and label on top and the
  // title underneath. Links to the scene or image (see highlightOf).
  function createHighlightCard(container, item, value, label, accent) {
    const card = createEl('a', 'os-card os-highlight')
    openInNewTab(card, item.href)
    if (accent) card.style.setProperty('--os-accent', accent)

    const media = createEl('div', 'os-highlight-media')
    // Images are shown whole, so portrait ones aren't cropped
    const img = createEl('img', item.isImage ? 'is-image' : '')
    img.src = item.cover
    img.loading = 'lazy'
    img.alt = ''
    media.appendChild(img)

    const overlay = createEl('div', 'os-highlight-overlay')
    overlay.appendChild(createEl('div', 'os-highlight-value', value))
    overlay.appendChild(createEl('span', 'os-highlight-label', label))
    media.appendChild(overlay)
    card.appendChild(media)

    card.appendChild(createEl('div', 'os-highlight-title', item.title))
    container.appendChild(card)
  }

  // What a highlight card shows for a scene or an image
  function highlightOf({ scene, image }) {
    return scene
      ? {
          href: `/scenes/${scene.id}`,
          cover: scene.paths.screenshot,
          title: getSceneTitle(scene),
        }
      : {
          href: `/images/${image.id}`,
          cover: image.paths.thumbnail,
          title: getImageTitle(image),
          isImage: true,
        }
  }

  function getSceneTitle(scene) {
    return (
      scene.title || (scene.files && scene.files[0]?.basename) || 'Untitled'
    )
  }

  function getImageTitle(image) {
    return image.title || image.files[0]?.basename || `Image ${image.id}`
  }

  // "1h 5m", "12m", "40s"
  function formatDuration(seconds) {
    const hours = Math.floor(seconds / 3600)
    const minutes = Math.floor((seconds % 3600) / 60)
    if (hours > 0) return `${hours}h ${minutes}m`
    if (minutes > 0) return `${minutes}m`
    if (seconds > 0) return `${Math.floor(seconds)}s`
    return '0m'
  }

  // A video's or session's time watched: past a minute, more than 30
  // seconds into the next one counts as a whole one (1m 33s is 2m, 1m 20s
  // is 1m)
  function formatWatched(seconds) {
    if (seconds < 60) return formatDuration(seconds)
    const minutes = Math.floor(seconds / 60) + (seconds % 60 > 30 ? 1 : 0)
    return formatDuration(minutes * 60)
  }

  // Longer spans get days: "1d 17h 41m"
  function formatLongDuration(seconds) {
    const days = Math.floor(seconds / 86400)
    if (days === 0) return formatDuration(seconds)
    const hours = Math.floor((seconds % 86400) / 3600)
    const minutes = Math.floor((seconds % 3600) / 60)
    return `${days}d ${hours}h ${minutes}m`
  }

  // Same units Stash uses on its own stats page: "143.9 GiB"
  function formatBytes(bytes) {
    const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB']
    let value = bytes || 0
    let i = 0
    while (value >= 1024 && i < units.length - 1) {
      value /= 1024
      i++
    }
    return `${i === 0 ? value : value.toFixed(1)} ${units[i]}`
  }

  function formatNumber(n) {
    return (n || 0).toLocaleString()
  }

  // "MM/DD/YY" from "YYYY-MM-DD"
  function formatShortDate(dayStr) {
    return formatDate(parseLocalDate(dayStr), {
      year: '2-digit',
      month: '2-digit',
      day: '2-digit',
    })
  }

  // ===== DATE & TIME FORMAT =====
  // Dates and times follow Stash's language (Settings > Interface), so
  // English (UK) shows "12 Nov" and 21:42 and English (US) "Nov 12" and
  // 9:42pm. The browser's language is used until it loads, or if it can't.
  function validLocale(code) {
    try {
      return code && Intl.DateTimeFormat.supportedLocalesOf(code).length > 0
        ? code
        : null
    } catch (e) {
      return null
    }
  }
  let locale = validLocale(navigator.language) || 'en-US'
  let uses24HourClock = false
  function setLocale(code) {
    locale = validLocale(code) || locale
    try {
      const format = new Intl.DateTimeFormat(locale, { hour: 'numeric' })
      const { hourCycle } = format.resolvedOptions()
      uses24HourClock = hourCycle
        ? hourCycle === 'h23' || hourCycle === 'h24'
        : !format.formatToParts(new Date()).some((p) => p.type === 'dayPeriod')
    } catch (e) {
      uses24HourClock = false
    }
  }
  setLocale(locale)
  const localeReady = callGQL({
    query: 'query { configuration { interface { language } } }',
  })
    .then((data) => setLocale(data.configuration?.interface?.language))
    .catch((e) => console.warn("[OStats] Couldn't read Stash's language:", e))

  function formatDate(date, options) {
    return date.toLocaleDateString(locale, options)
  }

  // Parse "YYYY-MM-DD" as local midnight. new Date('YYYY-MM-DD') would be
  // UTC midnight, which is the previous evening west of UTC.
  function parseLocalDate(dayStr) {
    const [year, month, day] = dayStr.split('-').map(Number)
    return new Date(year, month - 1, day)
  }

  // Watch time per day as plain seconds (older data stored { totalTime })
  function getWatchSeconds(dayData) {
    if (dayData && typeof dayData === 'object' && 'totalTime' in dayData) {
      return dayData.totalTime || 0
    }
    return dayData || 0
  }

  // Helper function to get consistent YYYY-MM-DD date string in local timezone
  function getLocalDateString(date) {
    const year = date.getFullYear()
    const month = String(date.getMonth() + 1).padStart(2, '0')
    const day = String(date.getDate()).padStart(2, '0')
    return `${year}-${month}-${day}`
  }

  // Show a YYYY-MM-DD day in the On This Day section and scroll to it
  function openDayInOnThisDay(dayStr) {
    const targetDate = parseLocalDate(dayStr)
    const now = new Date()
    const nowLocal = new Date(now.getFullYear(), now.getMonth(), now.getDate())
    const dayDiff = Math.round((targetDate - nowLocal) / (1000 * 60 * 60 * 24))

    if (window.onThisDayRender) {
      window.onThisDayRender(dayDiff)
    }

    const section = document.getElementById('on-this-day-section')
    if (section) {
      section.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }
  }

  // Fill a stat card's sub line with "<label> <date>" where the date opens
  // that day in the On This Day section
  function setSubWithDayLink(subEl, label, dayStr) {
    subEl.innerText = label ? `${label} ` : ''
    subEl.style.display = ''

    const dateLink = createEl('span', 'os-day-link', formatShortDate(dayStr))
    dateLink.title = 'Open in On This Day'
    dateLink.addEventListener('click', () => openDayInOnThisDay(dayStr))
    subEl.appendChild(dateLink)
  }

  // O history by day, built once and shared by every stat:
  //   dayMap:         day -> [{ scene, time }]
  //   imageDayMap:    day -> [{ image, time }] (empty with Hide Image O's)
  //   dayTotals:      day -> number of O's, image O's included
  //   sceneDayTotals: day -> number of scene O's
  //   lastO:          scene id -> time of that scene's latest O (ms)
  function buildOHistoryDayMap(scenes, imageOEvents = []) {
    const dayMap = new Map()
    const imageDayMap = new Map()
    const dayTotals = {}
    const sceneDayTotals = {}
    const lastO = new Map()

    scenes.forEach((scene) => {
      scene.o_history.forEach((timestamp) => {
        if (!timestamp) return
        const time = new Date(timestamp)
        if (isNaN(time.getTime())) return

        const day = getLocalDateString(time)
        if (!dayMap.has(day)) dayMap.set(day, [])
        dayMap.get(day).push({ scene, time })
        dayTotals[day] = (dayTotals[day] || 0) + 1
        sceneDayTotals[day] = (sceneDayTotals[day] || 0) + 1

        if (time.getTime() > (lastO.get(scene.id) || 0)) {
          lastO.set(scene.id, time.getTime())
        }
      })
    })

    imageOEvents.forEach(({ image, time }) => {
      const day = getLocalDateString(time)
      if (!imageDayMap.has(day)) imageDayMap.set(day, [])
      imageDayMap.get(day).push({ image, time })
      dayTotals[day] = (dayTotals[day] || 0) + 1
    })

    return { dayMap, imageDayMap, dayTotals, sceneDayTotals, lastO }
  }

  // orgasms today
  async function createOrgasmsToday(row, scenes, oHistoryCache) {
    // Get today in local timezone
    const now = new Date()
    const today = getLocalDateString(now) // YYYY-MM-DD format

    // Use pre-processed cache for instant lookup
    const todayCount = oHistoryCache.dayTotals[today] || 0

    createStatCard(row, {
      icon: '💦',
      value: todayCount,
      label: "O's Today",
      accent: 'var(--os-blue)',
    })
  }

  // watch time today
  function createWatchTimeTodayStat(row, watchTimeData) {
    const seconds = getWatchSeconds(watchTimeData[getTodayDate()])
    createStatCard(row, {
      icon: '📺',
      value: formatDuration(seconds),
      label: 'Watch Time Today',
      accent: 'var(--os-green)',
    })
  }

  // videos watched today: scenes played today or with an O today, counted
  // once each (the same count as On This Day)
  function createVideosWatchedToday(row, scenes, oHistoryCache) {
    const today = getTodayDate()
    const sceneIds = new Set()
    scenes.forEach((scene) => {
      if (
        scene.last_played_at &&
        getLocalDateString(new Date(scene.last_played_at)) === today
      ) {
        sceneIds.add(scene.id)
      }
    })
    ;(oHistoryCache.dayMap.get(today) || []).forEach((event) => {
      sceneIds.add(event.scene.id)
    })
    createStatCard(row, {
      icon: '🎞️',
      value: sceneIds.size,
      label: 'Videos Watched Today',
      accent: 'var(--os-amber)',
    })
  }

  // average watch time per O today. Image O's have no watch time, so only
  // scene O's count.
  function createAvgMinPerOToday(row, watchTimeData, oHistoryCache) {
    const today = getTodayDate()
    const os = oHistoryCache.sceneDayTotals[today] || 0
    const seconds = getWatchSeconds(watchTimeData[today])
    createStatCard(row, {
      icon: '⏱️',
      value: os > 0 ? formatDuration(seconds / os) : '–',
      label: 'Avg min/O Today',
      accent: 'var(--os-pink)',
    })
  }

  // Scenes watched this week: played this week (their latest play is) or
  // with an O this week, counted once each
  function countVideosThisWeek(scenes, oHistoryCache, daysSoFar) {
    const monday = daysSoFar[0]
    const sceneIds = new Set()
    scenes.forEach((scene) => {
      if (
        scene.last_played_at &&
        getLocalDateString(new Date(scene.last_played_at)) >= monday
      ) {
        sceneIds.add(scene.id)
      }
    })
    daysSoFar.forEach((day) => {
      ;(oHistoryCache.dayMap.get(day) || []).forEach((event) => {
        sceneIds.add(event.scene.id)
      })
    })
    return sceneIds.size
  }

  // record session - day with longest watch time
  async function createWatchTimeToday(row, watchTimeData) {
    let maxDuration = 0
    let maxDay = null

    // Find day with most watch time
    Object.keys(watchTimeData).forEach((day) => {
      const duration = getWatchSeconds(watchTimeData[day])
      if (duration > maxDuration) {
        maxDuration = duration
        maxDay = day
      }
    })

    const subEl = createStatCard(row, {
      icon: '⌛',
      value: formatDuration(maxDuration),
      label: 'Most Time Spent Watching in One Day',
      accent: 'var(--os-green)',
    })
    if (maxDay && maxDuration > 0) {
      setSubWithDayLink(subEl, 'on', maxDay)
    }
  }

  // Export/Import the data file (watch time and image O's) as JSON
  function createWatchTimeExportButton(row, oHistoryCache) {
    const container = createEl('div', 'os-toolbar')
    row.appendChild(container)

    // JSON Export Button
    const jsonBtn = createEl('button', 'os-btn', '💾 Export JSON')
    container.appendChild(jsonBtn)

    jsonBtn.addEventListener('click', async () => {
      jsonBtn.disabled = true
      jsonBtn.innerText = '⏳ Exporting...'

      try {
        const {
          watchTime: watchTimeData,
          imageOHistory,
          playback,
        } = await loadOData()

        // Watch time and scene O count per day
        const cleanedData = {}
        Object.keys(watchTimeData)
          .sort()
          .forEach((day) => {
            cleanedData[day] = {
              seconds: getWatchSeconds(watchTimeData[day]),
              o_count: oHistoryCache.sceneDayTotals[day] || 0,
            }
          })

        // Create JSON with metadata. Image O's are saved even with Hide
        // Image O's on; playback is what sessions are worked out from.
        const exportData = {
          version: '5.0',
          exported: new Date().toISOString(),
          data: cleanedData,
          image_o_history: imageOHistory,
          playback,
          totalDays: Object.keys(cleanedData).length,
          totalSeconds: Object.values(cleanedData).reduce(
            (sum, dayData) => sum + dayData.seconds,
            0,
          ),
          totalImageOs: Object.values(imageOHistory).reduce(
            (sum, times) => sum + times.length,
            0,
          ),
        }

        // Create download link
        const blob = new Blob([JSON.stringify(exportData, null, 2)], {
          type: 'application/json',
        })
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = `ostats-data-${getTodayDate()}.json`
        document.body.appendChild(a)
        a.click()
        document.body.removeChild(a)
        URL.revokeObjectURL(url)

        jsonBtn.innerText = '✓ Exported!'
        setTimeout(() => {
          jsonBtn.innerText = '💾 Export JSON'
          jsonBtn.disabled = false
        }, 2000)
      } catch (error) {
        console.error('[OStats] Export failed:', error)
        jsonBtn.innerText = '✗ Export Failed'
        setTimeout(() => {
          jsonBtn.innerText = '💾 Export JSON'
          jsonBtn.disabled = false
        }, 2000)
      }
    })

    // Import JSON Button
    const importBtn = createEl('button', 'os-btn', '📥 Import JSON')
    container.appendChild(importBtn)

    // Help icon with tooltip (on the right)
    const helpIcon = createEl('div', 'os-help', '?')
    helpIcon.title =
      "Watch time, sessions and the times of image O's are stored on your Stash server and sync across all devices. Use Export to backup your data to a JSON file and Import to restore it."
    container.appendChild(helpIcon)

    importBtn.addEventListener('click', () => {
      const input = document.createElement('input')
      input.type = 'file'
      input.accept = '.json'

      input.onchange = async (e) => {
        const file = e.target.files[0]
        if (!file) return

        importBtn.disabled = true
        importBtn.innerText = '⏳ Importing...'

        try {
          const text = await file.text()
          const importData = JSON.parse(text)

          // The server reads every format O Stats has exported: days under
          // "data" ({ seconds, o_count }, "seconds,oCount" or plain
          // numbers), very old backups that are just the days, and image
          // O's beside the days (export 4.0). O counts per day come from
          // Stash itself, so only the watch time is kept from the days.
          if (
            !importData ||
            typeof importData !== 'object' ||
            Array.isArray(importData)
          ) {
            throw new Error('Invalid file format')
          }

          // Replaces all watch time with the file's, and the image O's and
          // playback too when the file has them (older exports don't)
          const imported = await runPluginOperation({
            mode: 'save',
            o_data: JSON.stringify(importData),
          })
          if (!imported?.days && !imported?.image_os && !imported?.stretches) {
            throw new Error('Nothing to import found in the file')
          }

          const extras = [
            imported.image_os === null || imported.image_os === undefined
              ? null
              : `${imported.image_os} image O's`,
            imported.stretches ? 'sessions' : null,
          ].filter(Boolean)
          importBtn.innerText = `✓ Imported ${imported.days} days${extras.length ? `, ${extras.join(', ')}` : ''}`
          // Reload to show the imported data
          setTimeout(() => window.location.reload(), 1000)
        } catch (error) {
          console.error('[OStats] Import failed:', error)
          importBtn.innerText = '✗ Import Failed'
          setTimeout(() => {
            importBtn.innerText = '📥 Import JSON'
            importBtn.disabled = false
          }, 2000)
        }
      }

      input.click()
    })
  }

  // day with most orgasms
  async function createBestOrgasmDay(row, scenes, oHistoryCache) {
    // Use pre-processed totals
    const dayTotals = oHistoryCache.dayTotals

    const maxCount = Math.max(0, ...Object.values(dayTotals))
    // If multiple days tie for maxCount, choose the oldest (earliest) date.
    let bestDay = null
    if (maxCount > 0) {
      const daysWithMax = Object.keys(dayTotals).filter(
        (day) => dayTotals[day] === maxCount,
      )
      if (daysWithMax.length > 0) {
        // Dates are in YYYY-MM-DD so lexical sort gives chronological order
        daysWithMax.sort()
        bestDay = daysWithMax[0]
      }
    }

    const subEl = createStatCard(row, {
      icon: '☔',
      value: maxCount,
      label: "Most O's in One Day",
      accent: 'var(--os-purple)',
    })
    if (bestDay) {
      setSubWithDayLink(subEl, 'on', bestDay)
    }
  }

  // consecutive days streak
  async function createOrgasmStreak(row, scenes, oHistoryCache) {
    // Use pre-processed day set
    const daySet = new Set(Object.keys(oHistoryCache.dayTotals))

    const sortedDays = Array.from(daySet).sort().reverse()
    let streak = 0
    // Get today in local timezone
    const now = new Date()
    const todayStr = getLocalDateString(now)
    const hasOToday = daySet.has(todayStr)

    // Count consecutive days without an O starting from today
    let daysSinceLastO = 0
    if (!hasOToday) {
      // Count backwards from today until we find a day with an O
      // Cap at 30 days to prevent counting indefinitely if no O history exists
      const maxDaysToCheck = sortedDays.length > 0 ? 365 : 30
      for (let i = 0; i < maxDaysToCheck; i++) {
        const checkDate = new Date(now)
        checkDate.setDate(now.getDate() - i)
        const checkDateStr = getLocalDateString(checkDate)

        if (daySet.has(checkDateStr)) {
          // Found a day with an O, stop counting
          break
        }
        daysSinceLastO++
      }
    }

    // If no O today, start checking from yesterday
    const startOffset = hasOToday ? 0 : 1

    for (let i = 0; i < sortedDays.length; i++) {
      // Calculate expected date string
      const expectedDate = new Date(now)
      expectedDate.setDate(now.getDate() - (i + startOffset))
      const expectedDateStr = getLocalDateString(expectedDate)

      if (sortedDays[i] === expectedDateStr) {
        streak++
      } else {
        break
      }
    }

    // Calculate highest streak ever and track dates
    let highestStreak = 0
    let currentStreak = 0
    let highestStreakStart = null
    let highestStreakEnd = null
    let currentStreakStart = null
    const allSortedDays = Array.from(daySet).sort()

    for (let i = 0; i < allSortedDays.length; i++) {
      if (i === 0) {
        currentStreak = 1
        currentStreakStart = allSortedDays[i]
      } else {
        const prevDate = parseLocalDate(allSortedDays[i - 1])
        const currDate = parseLocalDate(allSortedDays[i])
        const dayDiff = Math.round(
          (currDate - prevDate) / (1000 * 60 * 60 * 24),
        )

        if (dayDiff === 1) {
          currentStreak++
        } else {
          if (currentStreak > highestStreak) {
            highestStreak = currentStreak
            highestStreakStart = currentStreakStart
            highestStreakEnd = allSortedDays[i - 1]
          }
          currentStreak = 1
          currentStreakStart = allSortedDays[i]
        }
      }
    }
    // Check final streak
    if (currentStreak > highestStreak) {
      highestStreak = currentStreak
      highestStreakStart = currentStreakStart
      highestStreakEnd = allSortedDays[allSortedDays.length - 1]
    }

    // Determine if we should show "No Nut Streak" mode (2 or more days without O)
    // Only activate if there's some O history (otherwise streak is just 0)
    const isNoNutMode =
      sortedDays.length > 0 && daysSinceLastO > 1 && !hasOToday

    let displayStreak
    let streakHeading
    let streakIcon
    if (isNoNutMode) {
      // No Nut Streak Counter mode
      displayStreak = daysSinceLastO
      streakHeading = 'No Nut Streak'
      streakIcon = '🥜'
    } else if (streak > 0 && !hasOToday) {
      // Show tombstone if there's a streak but no O today (streak will be lost)
      displayStreak = streak
      streakHeading = 'Streak'
      streakIcon = '🪦'
    } else {
      // Normal streak mode
      displayStreak = streak
      streakHeading = 'Streak'
      streakIcon = '🔥'
    }

    // Format tooltip with dates
    let tooltip = null
    if (highestStreak > 0 && highestStreakStart && highestStreakEnd) {
      const formatDate = (dateStr) => {
        const [year, month, day] = dateStr.split('-')
        return `${month}/${day}/${year}`
      }
      tooltip = `Highest Streak: ${highestStreak} days\n${formatDate(highestStreakStart)}\nto\n${formatDate(highestStreakEnd)}`
    }
    const subEl = createStatCard(row, {
      icon: streakIcon,
      value: displayStreak,
      label: streakHeading,
      accent: 'var(--os-orange)',
      tooltip,
    })

    // Best streak with its first and last day; the dates open On This Day
    if (highestStreak > 0 && highestStreakStart && highestStreakEnd) {
      setSubWithDayLink(
        subEl,
        `Best: ${highestStreak} day${highestStreak === 1 ? '' : 's'},`,
        highestStreakStart,
      )
      if (highestStreakEnd !== highestStreakStart) {
        subEl.append(' – ')
        const endLink = createEl(
          'span',
          'os-day-link',
          formatShortDate(highestStreakEnd),
        )
        endLink.title = 'Open in On This Day'
        endLink.addEventListener('click', () =>
          openDayInOnThisDay(highestStreakEnd),
        )
        subEl.appendChild(endLink)
      }
    }
  }

  // average O per minute of watch time (overall)
  async function createAverageOPerMinute(
    row,
    scenes,
    watchTimeData,
    oHistoryCache,
  ) {
    // Get total watch time in seconds and find first day with watch time
    let totalWatchTimeSeconds = 0
    let firstWatchDay = null

    const watchDays = Object.keys(watchTimeData).sort()
    if (watchDays.length > 0) {
      firstWatchDay = watchDays[0]
    }

    Object.values(watchTimeData).forEach((dayData) => {
      totalWatchTimeSeconds += getWatchSeconds(dayData)
    })

    // Count total O's only from first watch day onward using cache. Image
    // O's have no watch time, so only scene O's count.
    const { sceneDayTotals } = oHistoryCache
    let totalOs = 0
    if (firstWatchDay) {
      Object.keys(sceneDayTotals).forEach((day) => {
        if (day >= firstWatchDay) {
          totalOs += sceneDayTotals[day]
        }
      })
    } else {
      // If no watch history, count all O's
      Object.values(sceneDayTotals).forEach((count) => {
        totalOs += count
      })
    }

    // Convert to minutes
    const totalWatchTimeMinutes = totalWatchTimeSeconds / 60

    // Calculate average minutes per O
    let avgMinPerO = 0
    if (totalOs > 0) {
      avgMinPerO = totalWatchTimeMinutes / totalOs
    }

    // Format the display with time unit
    let displayText = '0s'
    if (avgMinPerO > 0) {
      if (avgMinPerO >= 60) {
        // Show hours
        const hours = avgMinPerO / 60
        displayText = hours.toFixed(1) + 'h'
      } else if (avgMinPerO >= 1) {
        // Show minutes
        if (avgMinPerO >= 10) {
          displayText = avgMinPerO.toFixed(1) + 'm'
        } else {
          displayText = avgMinPerO.toFixed(2) + 'm'
        }
      } else {
        // Show seconds
        const seconds = avgMinPerO * 60
        displayText = seconds.toFixed(0) + 's'
      }
    }

    createStatCard(row, {
      icon: '⏱️',
      value: displayText,
      label: 'Average min/O',
      sub: 'Watch time per O',
      accent: 'var(--os-pink)',
    })
  }

  // scene with most orgasms
  async function createMostOScene(row, scenes) {
    let maxScene = null
    let maxCount = 0

    scenes.forEach((scene) => {
      const count = scene.o_counter || 0
      if (count > maxCount) {
        maxCount = count
        maxScene = scene
      }
    })

    if (maxScene) {
      createHighlightCard(
        row,
        highlightOf({ scene: maxScene }),
        `${maxCount} O's`,
        "Most O's",
        'var(--os-blue)',
      )
    }
  }

  // longest watched scene
  function createLongestWatchedScene(row, scenes) {
    let maxScene = null
    let maxDuration = 0

    scenes.forEach((scene) => {
      const duration = scene.play_duration || 0
      if (duration > maxDuration) {
        maxDuration = duration
        maxScene = scene
      }
    })

    if (maxScene) {
      const hours = Math.floor(maxDuration / 3600)
      const minutes = Math.floor((maxDuration % 3600) / 60)
      const seconds = Math.floor(maxDuration % 60)
      let timeStr = ''
      if (hours > 0) {
        timeStr = `${hours}h ${minutes}m`
      } else if (minutes > 0) {
        timeStr = `${minutes}m ${seconds}s`
      } else {
        timeStr = `${seconds}s`
      }
      createHighlightCard(
        row,
        highlightOf({ scene: maxScene }),
        timeStr,
        'Longest Played',
        'var(--os-green)',
      )
    }
  }

  // The scene whose latest O is the newest (or the oldest)
  function findSceneByLastO(scenes, oHistoryCache, pickNewest) {
    let found = null
    let foundTime = null
    scenes.forEach((scene) => {
      const time = oHistoryCache.lastO.get(scene.id)
      if (!time) return
      if (
        foundTime === null ||
        (pickNewest ? time > foundTime : time < foundTime)
      ) {
        found = scene
        foundTime = time
      }
    })
    return found ? { scene: found, time: new Date(foundTime) } : null
  }

  // most recent O scene
  function createMostRecentOScene(row, scenes, oHistoryCache) {
    const result = findSceneByLastO(scenes, oHistoryCache, true)
    if (!result) return
    createHighlightCard(
      row,
      highlightOf(result),
      formatTimeAgo(result.time),
      'Most Recent O',
      'var(--os-purple)',
    )
  }

  // oldest O scene: the scene whose latest O is the longest ago
  function createOldestOScene(row, scenes, oHistoryCache) {
    const result = findSceneByLastO(scenes, oHistoryCache, false)
    if (!result) return
    createHighlightCard(
      row,
      highlightOf(result),
      formatTimeAgo(result.time),
      'Oldest O',
      'var(--os-amber)',
    )
  }

  // image with most orgasms (Stash's count, so O's from before O Stats
  // saved image O's count too)
  function createMostOImage(row, images) {
    let maxImage = null
    images.forEach((image) => {
      if (image.o_counter > (maxImage?.o_counter || 0)) maxImage = image
    })
    if (!maxImage) return
    createHighlightCard(
      row,
      highlightOf({ image: maxImage }),
      `${maxImage.o_counter} O${maxImage.o_counter === 1 ? '' : "'s"}`,
      "Image with Most O's",
      'var(--os-orange)',
    )
  }

  // ===== THIS WEEK =====
  // The weekly part of the Today & Weekly cards: this week from Monday up
  // to today, next to the same days of last week and of a usual week, with
  // the week day by day (this week's bars in front of last week's
  // outlines). createWeekTrends works the weeks out once; addTo adds a
  // stat's weekly part to the bottom of a card.
  function createWeekTrends(oHistoryCache, watchTimeData) {
    const watchTotals = {}
    Object.keys(watchTimeData).forEach((day) => {
      watchTotals[day] = getWatchSeconds(watchTimeData[day])
    })
    const oTotals = oHistoryCache.dayTotals
    const sceneOTotals = oHistoryCache.sceneDayTotals
    const sum = (totals, days) =>
      days.reduce((total, day) => total + (totals[day] || 0), 0)

    // Monday first; elapsed counts the days so far, today included
    const now = new Date()
    const elapsed = ((now.getDay() + 6) % 7) + 1
    function weekOf(weeksBack) {
      const days = []
      for (let i = 0; i < 7; i++) {
        days.push(
          getLocalDateString(
            new Date(
              now.getFullYear(),
              now.getMonth(),
              now.getDate() - (elapsed - 1) - weeksBack * 7 + i,
            ),
          ),
        )
      }
      return days
    }
    const thisWeek = weekOf(0)
    const lastWeek = weekOf(1)
    const soFar = (week) => week.slice(0, elapsed)

    // A usual week: the same days of every earlier week since the stat's
    // data starts. Only whole weeks count, so the week tracking began in
    // doesn't pull the average down; nor do weeks before watch time was
    // tracked, though O's often go back further.
    const firstActive = (totals) =>
      Object.keys(totals)
        .filter((day) => totals[day] > 0)
        .sort()[0]
    function earlierSince(firstDay) {
      const weekList = []
      for (let back = 1; firstDay && weekOf(back)[0] >= firstDay; back++) {
        weekList.push(soFar(weekOf(back)))
      }
      return { days: weekList.flat(), weeks: weekList.length, weekList }
    }
    const sinceO = earlierSince(firstActive(oTotals))
    const sinceWatch = earlierSince(firstActive(watchTotals))

    const weekdayName = (day) =>
      parseLocalDate(day).toLocaleDateString(locale, { weekday: 'short' })
    const formatCount = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(1))

    // Totals add up over the days; ratios (min/O) are worked out over all
    // of them at once, so a usual week's is the ratio of the totals. Counts
    // of different things (videos) are counted week by week, so one
    // watched in two weeks counts in both.
    const metrics = {
      os: {
        earlier: sinceO,
        measure: (days) => sum(oTotals, days),
        format: formatCount,
        weekText: () => ' this week',
      },
      watch: {
        earlier: sinceWatch,
        measure: (days) => sum(watchTotals, days),
        format: formatDuration,
        weekText: () => ' this week',
      },
      oDays: {
        earlier: sinceO,
        measure: (days) => days.filter((day) => (oTotals[day] || 0) > 0).length,
        format: formatCount,
        weekText: (value) =>
          ` day${value === 1 ? '' : 's'} with an O this week`,
      },
      // Image O's have no watch time, so only scene O's count
      avgMinPerO: {
        earlier: sinceWatch,
        isRatio: true,
        measure: (days) => {
          const os = sum(sceneOTotals, days)
          return os > 0 ? sum(watchTotals, days) / os : null
        },
        format: formatDuration,
        weekText: () => ' this week',
      },
    }

    // The weekly part of a card: a line on top, then (from addTo) the days
    // and the comparisons
    function startWeekPart(card, value, text) {
      const part = createEl('div', 'os-week')
      const total = createEl('div', 'os-week-total')
      total.appendChild(createEl('strong', '', value))
      total.append(text)
      part.appendChild(total)
      card.appendChild(part)
      return part
    }

    function addTo(card, key) {
      const metric = metrics[key]
      const current = metric.measure(soFar(thisWeek))
      const last = metric.measure(soFar(lastWeek))
      const {
        days: earlierDays,
        weeks: earlierWeeks,
        weekList,
      } = metric.earlier
      let usual = null
      if (earlierWeeks > 0) {
        if (metric.isRatio) {
          usual = metric.measure(earlierDays)
        } else if (metric.perWeek) {
          usual =
            weekList.reduce((total, days) => total + metric.measure(days), 0) /
            earlierWeeks
        } else {
          usual = metric.measure(earlierDays) / earlierWeeks
        }
      }

      const part = startWeekPart(
        card,
        current === null ? '–' : metric.format(current),
        metric.weekText(current),
      )

      // Day by day: this week in front, last week's outline behind
      const daily = (week) => week.map((day) => metric.measure([day]))
      const thisDaily = daily(thisWeek)
      const lastDaily = daily(lastWeek)
      const maxValue = Math.max(
        0,
        ...thisDaily.slice(0, elapsed).filter((v) => v !== null),
        ...lastDaily.filter((v) => v !== null),
      )
      const height = (value) =>
        value && maxValue ? `max(3px, ${(value / maxValue) * 100}%)` : '0'
      const strip = createEl('div', 'os-week-days')
      const labels = createEl('div', 'os-week-labels')
      thisWeek.forEach((day, i) => {
        const isFuture = i >= elapsed
        const col = createEl('div', 'os-week-day')
        const ghost = createEl('div', 'os-week-ghost')
        ghost.style.height = height(lastDaily[i])
        col.appendChild(ghost)
        if (!isFuture) {
          const bar = createEl('div', 'os-week-bar')
          bar.style.height = height(thisDaily[i])
          col.appendChild(bar)
          col.classList.add('is-clickable')
          col.addEventListener('click', () => openDayInOnThisDay(day))
        }
        const show = (value) => (value === null ? 'none' : metric.format(value))
        col.title =
          `${weekdayName(day)} ${formatShortDate(day)}: ` +
          `${isFuture ? 'still to come' : show(thisDaily[i])} · last week ${show(lastDaily[i])}`
        strip.appendChild(col)
        labels.appendChild(
          createEl(
            'span',
            i === elapsed - 1 ? 'is-today' : '',
            weekdayName(day).charAt(0),
          ),
        )
      })
      part.append(strip, labels)

      // Comparison lines: the other week's value and the change from it
      function addCompare(label, other, trend) {
        const line = createEl('div', 'os-week-compare')
        const text = createEl('span', '', `${label} `)
        text.appendChild(
          createEl('strong', '', other === null ? '–' : metric.format(other)),
        )
        line.appendChild(text)
        if (trend) {
          line.appendChild(
            createEl('span', `os-trend ${trend.className}`, trend.text),
          )
        }
        part.appendChild(line)
      }
      function trendFrom(other, asPercent) {
        if (current === null || other === null) return null
        const delta = current - other
        if (asPercent) {
          if (other === 0) {
            return current > 0 ? { className: 'is-up', text: '▲' } : null
          }
          const percent = Math.round((delta / other) * 100)
          if (Math.abs(percent) < 5) return { className: 'is-even', text: '≈' }
          return percent > 0
            ? { className: 'is-up', text: `▲ ${percent}%` }
            : { className: 'is-down', text: `▼ ${-percent}%` }
        }
        if (delta === 0) return { className: 'is-even', text: '=' }
        return delta > 0
          ? { className: 'is-up', text: `▲ ${metric.format(delta)}` }
          : { className: 'is-down', text: `▼ ${metric.format(-delta)}` }
      }
      addCompare('Last week', last, trendFrom(last, false))
      if (earlierWeeks > 0) {
        addCompare('Usual', usual, trendFrom(usual, true))
      } else {
        part.appendChild(
          createEl('div', 'os-week-compare', 'No earlier weeks yet'),
        )
      }
    }

    // Which days are compared, said once (on the Weekly toggle) so the
    // cards can stay short
    const days =
      elapsed === 1 ? 'Monday' : `Mon–${weekdayName(thisWeek[elapsed - 1])}`

    // Videos watched: each scene played or with an O that day, counted
    // once. Needs the scenes' play history, which loads after the page.
    function addVideos(scenes) {
      const videosByDay = new Map()
      const addVideo = (day, sceneId) => {
        if (!videosByDay.has(day)) videosByDay.set(day, new Set())
        videosByDay.get(day).add(sceneId)
      }
      scenes.forEach((scene) => {
        scene.play_history.forEach((timestamp) => {
          const time = new Date(timestamp)
          if (!isNaN(time.getTime())) {
            addVideo(getLocalDateString(time), scene.id)
          }
        })
      })
      oHistoryCache.dayMap.forEach((events, day) => {
        events.forEach((event) => addVideo(day, event.scene.id))
      })
      const counts = {}
      videosByDay.forEach((ids, day) => {
        counts[day] = ids.size
      })
      metrics.videos = {
        earlier: earlierSince(firstActive(counts)),
        perWeek: true,
        measure: (days) => {
          const ids = new Set()
          days.forEach((day) =>
            videosByDay.get(day)?.forEach((id) => ids.add(id)),
          )
          return ids.size
        },
        format: formatCount,
        weekText: (value) => ` video${value === 1 ? '' : 's'} this week`,
      }
    }

    return {
      // Which days the weekly parts compare, for the toggle's tooltip
      note: `${days}, compared with the same days of last week and of a usual week`,
      // This week's days up to today
      daysSoFar: soFar(thisWeek),
      addTo,
      // A weekly line alone, until a stat's day-by-day history is ready
      addTotal: startWeekPart,
      addVideos,
    }
  }

  // ===== TOP PERFORMING =====
  // Your top performers, tags and studios, by O's or by views. A scene's
  // O's and views count for each performer and tag in it, and its studio.
  // Three rows of three (see .os-top-list)
  const TOP_PERFORMING_ROWS = 9

  // A play, or an O on a scene with no play logged
  function getViews(scene) {
    return Math.max(scene.play_count, scene.o_counter > 0 ? 1 : 0)
  }

  function createTopPerforming(parent, scenes) {
    let totalOs = 0
    let totalViews = 0
    const groups = {
      performers: new Map(),
      tags: new Map(),
      studios: new Map(),
    }
    function count(map, entity, scene) {
      if (!map.has(entity.id)) {
        map.set(entity.id, { ...entity, os: 0, views: 0 })
      }
      const entry = map.get(entity.id)
      entry.os += scene.o_counter
      entry.views += getViews(scene)
    }
    scenes.forEach((scene) => {
      totalOs += scene.o_counter
      totalViews += getViews(scene)
      scene.performers.forEach((performer) =>
        count(groups.performers, performer, scene),
      )
      scene.tags.forEach((tag) => count(groups.tags, tag, scene))
      if (scene.studio) count(groups.studios, scene.studio, scene)
    })
    if (totalOs === 0 && totalViews === 0) return
    // "1 O", "3 O's", "2 views"
    const plural = (n, word) =>
      `${n} ${word}${n === 1 ? '' : word === 'O' ? "'s" : 's'}`

    const card = createEl('div', 'os-card os-chart os-top')
    card.style.setProperty('--os-accent', 'var(--os-blue)')
    parent.appendChild(card)

    const head = createEl('div', 'os-chart-head')
    // Named after what's shown: Top Performers, Top Tags or Top Studios
    const title = createEl('h4', 'os-chart-title')
    head.appendChild(title)
    const actions = createEl('div', 'os-chart-actions')
    head.appendChild(actions)
    card.appendChild(head)

    const list = createEl('div', 'os-top-list')
    card.appendChild(list)

    let kind = 'performers'
    let sort = 'os'
    function addSwitcher(options, onPick) {
      const switcher = createEl('div', 'os-segmented')
      const buttons = options.map(([value, label]) => {
        const button = createEl('button', '', label)
        button.type = 'button'
        button.dataset.value = value
        button.addEventListener('click', () => {
          onPick(value)
          render()
        })
        switcher.appendChild(button)
        return button
      })
      actions.appendChild(switcher)
      return buttons
    }
    const kindButtons = addSwitcher(
      [
        ['performers', 'Performers'],
        ['tags', 'Tags'],
        ['studios', 'Studios'],
      ],
      (value) => (kind = value),
    )
    const sortButtons = addSwitcher(
      [
        ['os', "Most O's"],
        ['views', 'Most Views'],
      ],
      (value) => (sort = value),
    )

    function render() {
      title.innerText = `Top ${kind.charAt(0).toUpperCase()}${kind.slice(1)}`
      kindButtons.forEach((b) =>
        b.classList.toggle('is-active', b.dataset.value === kind),
      )
      sortButtons.forEach((b) =>
        b.classList.toggle('is-active', b.dataset.value === sort),
      )

      // Ties go to the other count: fewer views for O's, more O's for views
      const entries = [...groups[kind].values()]
        .filter((entry) => entry[sort] > 0)
        .sort((a, b) =>
          sort === 'os'
            ? b.os - a.os || a.views - b.views
            : b.views - a.views || b.os - a.os,
        )
        .slice(0, TOP_PERFORMING_ROWS)

      list.innerHTML = ''
      if (entries.length === 0) {
        list.appendChild(
          createEl(
            'div',
            'os-empty',
            `No ${kind} with ${sort === 'os' ? 'an O' : 'a view'} yet`,
          ),
        )
        return
      }

      entries.forEach((entry, index) => {
        const row = createEl('a', 'os-top-row')
        openInNewTab(row, `/${kind}/${entry.id}`)
        row.title =
          sort === 'os'
            ? `${Math.round((entry.os / totalOs) * 100)}% of all your O's`
            : `${Math.round((entry.views / totalViews) * 100)}% of all your views`

        if (kind === 'performers' && entry.image_path) {
          const avatar = createEl('img', 'os-top-avatar')
          avatar.src = entry.image_path
          avatar.loading = 'lazy'
          avatar.alt = ''
          row.appendChild(avatar)
        } else {
          row.appendChild(
            createEl(
              'span',
              'os-top-avatar is-initial',
              (entry.name || '?').charAt(0).toUpperCase(),
            ),
          )
        }

        const info = createEl('div', 'os-top-info')
        const top = createEl('div', 'os-top-top')
        top.appendChild(
          createEl('span', 'os-top-name', entry.name || 'Unnamed'),
        )
        top.appendChild(createEl('span', 'os-top-rank', `#${index + 1}`))
        info.appendChild(top)
        info.appendChild(
          createEl(
            'div',
            'os-top-meta',
            `${plural(entry.os, 'O')} · ${plural(entry.views, 'view')}`,
          ),
        )
        row.appendChild(info)
        list.appendChild(row)
      })
    }
    render()
  }

  // ===== LIBRARY GROWTH =====
  // How the library has grown: the total at the end of each month (or
  // year), as bars like the O and watch time graphs. Videos and storage
  // come from when each scene was added to Stash; O's come from the O
  // history, and watch time from what O Stats has tracked.
  //
  // Stash forgets a deleted scene (and its O's) completely, so every tab's
  // total at the end of each month is saved in odata.json (osaver.py).
  // Once a month is over it stays as saved, so deleting a scene only lowers
  // this month. Months from before they were saved come from what's still
  // there.

  // Every scene in the library: the month it was added, when, and the size
  // of its files
  async function getLibraryGrowthScenes() {
    const data = await callGQL({
      query: `query {
        findScenes(filter: { per_page: -1 }) {
          scenes { created_at files { size } }
        }
      }`,
    })
    const scenes = []
    ;(data.findScenes?.scenes || []).forEach((scene) => {
      const added = new Date(scene.created_at)
      if (isNaN(added.getTime())) return
      scenes.push({
        month: getLocalDateString(added).slice(0, 7),
        addedMs: added.getTime(),
        size: (scene.files || []).reduce(
          (sum, file) => sum + (Number(file.size) || 0),
          0,
        ),
      })
    })
    return scenes
  }

  // 'YYYY-MM' -> the month after it
  function nextMonthKey(key) {
    const [year, month] = key.split('-').map(Number)
    return getLocalDateString(new Date(year, month, 1)).slice(0, 7)
  }

  // The tabs of Library Growth, all saved month by month
  const GROWTH_METRICS = ['videos', 'storage', 'os', 'watch']

  // Each tab's total at the end of each month, from the first one to this
  // one: { 'YYYY-MM': { videos, storage, os, watch } }. This month is
  // Stash as it is; past months are as saved, or else the month before
  // plus what was added in it that's still there. The month of the last
  // save also gets what came after that save: scenes and O's by their
  // time, watch time by day (it only grows, so the larger of the two).
  function getLibraryTotals(libraryScenes, oHistoryCache, watchTimeData, saved) {
    const months = saved?.months || {}
    const savedMonth = saved?.saved_month || null
    const savedAtMs = saved?.saved_at ? new Date(saved.saved_at).getTime() : NaN
    const thisMonth = getLocalDateString(new Date()).slice(0, 7)

    const empty = () => ({ videos: 0, storage: 0, os: 0, watch: 0 })
    const added = {}
    const now = empty()
    const sinceSave = empty()
    function add(month, metric, amount, timeMs) {
      added[month] = added[month] || empty()
      added[month][metric] += amount
      now[metric] += amount
      if (month === savedMonth && timeMs > savedAtMs) {
        sinceSave[metric] += amount
      }
    }
    libraryScenes.forEach(({ month, addedMs, size }) => {
      add(month, 'videos', 1, addedMs)
      add(month, 'storage', size, addedMs)
    })
    ;[oHistoryCache.dayMap, oHistoryCache.imageDayMap].forEach((dayMap) =>
      dayMap.forEach((events, day) =>
        events.forEach(({ time }) =>
          add(day.slice(0, 7), 'os', 1, time.getTime()),
        ),
      ),
    )
    Object.keys(watchTimeData).forEach((day) => {
      const seconds = getWatchSeconds(watchTimeData[day])
      if (seconds > 0) add(day.slice(0, 7), 'watch', seconds, NaN)
    })

    const totals = {}
    const first = Object.keys(added).concat(Object.keys(months)).sort()[0]
    if (!first) return totals
    let previous = empty()
    for (let key = first; key <= thisMonth; key = nextMonthKey(key)) {
      const value = {}
      GROWTH_METRICS.forEach((metric) => {
        const live = previous[metric] + (added[key]?.[metric] || 0)
        const kept = months[key]?.[metric]
        if (key === thisMonth) {
          value[metric] = now[metric]
        } else if (typeof kept !== 'number') {
          value[metric] = live
        } else if (key !== savedMonth) {
          value[metric] = kept
        } else if (metric === 'watch') {
          value[metric] = Math.max(kept, live)
        } else {
          value[metric] = kept + sinceSave[metric]
        }
      })
      totals[key] = value
      previous = value
    }
    return totals
  }

  // Save the totals when they've changed (osaver.py keeps past months as
  // they were first saved)
  function saveLibraryTotals(totals, saved) {
    const thisMonth = getLocalDateString(new Date()).slice(0, 7)
    const unchanged =
      saved?.saved_month === thisMonth &&
      Object.keys(totals).every((key) =>
        GROWTH_METRICS.every(
          (metric) => saved.months?.[key]?.[metric] === totals[key][metric],
        ),
      )
    if (unchanged) return
    runPluginOperation({
      mode: 'library_growth',
      months: JSON.stringify(totals),
      month: thisMonth,
      saved_at: new Date().toISOString(),
    })
      .then(() => debugLog('Saved library growth'))
      .catch((err) =>
        console.error('[OStats] Failed to save library growth:', err),
      )
  }

  function createLibraryGrowth(parent, libraryTotals) {
    // Change per month: 'YYYY-MM' -> amount (less than none when more was
    // deleted than added). Each tab starts at its own first month.
    const addedByMonth = { videos: {}, storage: {}, os: {}, watch: {} }
    let previous = { videos: 0, storage: 0, os: 0, watch: 0 }
    Object.keys(libraryTotals)
      .sort()
      .forEach((month) => {
        GROWTH_METRICS.forEach((metric) => {
          const value = libraryTotals[month][metric]
          if (value === 0 && previous[metric] === 0) return
          addedByMonth[metric][month] = value - previous[metric]
        })
        previous = libraryTotals[month]
      })

    const metrics = {
      videos: {
        label: 'Videos',
        accent: 'var(--os-blue)',
        format: formatNumber,
        total: (n) => `${formatNumber(n)} video${n === 1 ? '' : 's'}`,
      },
      storage: {
        label: 'Storage',
        accent: 'var(--os-gray)',
        format: formatBytes,
        total: formatBytes,
      },
      os: {
        label: "O's",
        accent: 'var(--os-blue)',
        format: formatNumber,
        total: (n) => `${formatNumber(n)} O${n === 1 ? '' : "'s"}`,
      },
      watch: {
        label: 'Watch Time',
        accent: 'var(--os-green)',
        format: formatDuration,
        total: (n) => `${formatLongDuration(n)} watched`,
      },
    }
    const firstMonth = Object.keys(addedByMonth.videos)
      .concat(Object.keys(addedByMonth.os))
      .sort()[0]
    if (!firstMonth) return

    const card = createEl('div', 'os-card os-chart os-growth')
    parent.appendChild(card)

    // Header: the metric and its total on the left, switchers on the right
    const head = createEl('div', 'os-chart-head')
    card.appendChild(head)
    const titleWrap = createEl('div')
    const title = createEl('h4', 'os-chart-title')
    titleWrap.appendChild(title)
    const totalEl = createEl('div', 'os-chart-total')
    titleWrap.appendChild(totalEl)
    head.appendChild(titleWrap)
    const actions = createEl('div', 'os-chart-actions')
    head.appendChild(actions)

    let metric = 'videos'
    let view = 'month'
    // The year shown in the month view
    const thisYear = new Date().getFullYear()
    let year = thisYear
    // Each metric starts at its own first year (O's often start later)
    const firstYearOf = () => {
      const first = Object.keys(addedByMonth[metric]).sort()[0]
      return first ? Number(first.slice(0, 4)) : thisYear
    }

    function addSwitcher(options, isActive, onPick) {
      const switcher = createEl('div', 'os-segmented')
      const buttons = options.map(([value, label]) => {
        const button = createEl('button', '', label)
        button.type = 'button'
        button.addEventListener('click', () => {
          onPick(value)
          render()
        })
        switcher.appendChild(button)
        return [value, button]
      })
      actions.appendChild(switcher)
      return () =>
        buttons.forEach(([value, button]) =>
          button.classList.toggle('is-active', isActive(value)),
        )
    }
    const showMetric = addSwitcher(
      Object.keys(metrics).map((key) => [key, metrics[key].label]),
      (value) => value === metric,
      (value) => (metric = value),
    )
    const showView = addSwitcher(
      [
        ['month', 'Months'],
        ['year', 'Years'],
      ],
      (value) => value === view,
      (value) => {
        view = value
        year = thisYear
      },
    )

    const plot = createEl('div', 'os-chart-plot')
    card.appendChild(plot)

    // Footer: previous / year / next, for the month view
    const foot = createEl('div', 'os-chart-foot')
    const pager = createEl('div', 'os-pager')
    const prevBtn = createEl('button', 'os-btn os-btn-icon', '‹')
    prevBtn.title = 'Previous year'
    const periodLabel = createEl('span', 'os-pager-label')
    const nextBtn = createEl('button', 'os-btn os-btn-icon', '›')
    nextBtn.title = 'Next year'
    pager.append(prevBtn, periodLabel, nextBtn)
    foot.appendChild(pager)
    card.appendChild(foot)
    prevBtn.addEventListener('click', () => {
      if (year > firstYearOf()) {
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

    // The total at the end of a month, and what was added in it
    const monthKey = (y, m) => `${y}-${String(m + 1).padStart(2, '0')}`
    function totalThrough(key) {
      const totals = addedByMonth[metric]
      return Object.keys(totals).reduce(
        (sum, month) => sum + (month <= key ? totals[month] : 0),
        0,
      )
    }

    function render() {
      const { label, accent, format, total } = metrics[metric]
      card.style.setProperty('--os-accent', accent)
      title.innerText = `${label} Over Time`
      showMetric()
      year = Math.max(year, firstYearOf())
      showView()

      const now = new Date()
      const currentKey = monthKey(now.getFullYear(), now.getMonth())
      const grandTotal = totalThrough(currentKey)
      const addedThisYear = grandTotal - totalThrough(`${thisYear - 1}-12`)
      // "+3", "−1"
      const signed = (n) => (n < 0 ? `−${format(-n)}` : `+${format(n)}`)
      totalEl.innerHTML = ''
      totalEl.append(
        createEl('strong', '', total(grandTotal)),
        ` · ${signed(addedThisYear)} this year`,
      )

      // Bars: the total at the end of each month of the year, or of each
      // year; months still to come stay empty
      const bars = []
      if (view === 'month') {
        for (let m = 0; m < 12; m++) {
          const key = monthKey(year, m)
          const isFuture = key > currentKey
          bars.push({
            label: new Date(year, m, 1).toLocaleDateString(locale, {
              month: 'short',
            }),
            long: new Date(year, m, 1).toLocaleDateString(locale, {
              month: 'long',
              year: 'numeric',
            }),
            value: isFuture ? null : totalThrough(key),
            added: isFuture ? null : addedByMonth[metric][key] || 0,
            isCurrent: key === currentKey,
          })
        }
        periodLabel.innerText = String(year)
        prevBtn.disabled = year <= firstYearOf()
        nextBtn.disabled = year >= thisYear
        foot.style.display = ''
      } else {
        for (let y = firstYearOf(); y <= thisYear; y++) {
          const end = y === thisYear ? currentKey : `${y}-12`
          bars.push({
            label: String(y),
            long: String(y),
            year: y,
            value: totalThrough(end),
            added: totalThrough(end) - totalThrough(`${y - 1}-12`),
            isCurrent: y === thisYear,
          })
        }
        foot.style.display = 'none'
      }

      const maxValue = Math.max(1, ...bars.map((bar) => bar.value || 0))
      plot.innerHTML = ''
      plot.classList.toggle('is-dense', bars.length > 12)
      const grid = createEl('div', 'os-chart-grid')
      for (let i = 0; i < 4; i++) grid.appendChild(createEl('span'))
      plot.appendChild(grid)

      bars.forEach((bar) => {
        const col = createEl('div', 'os-chart-col')
        if (bar.isCurrent) col.classList.add('is-current')
        plot.appendChild(col)
        const barArea = createEl('div', 'os-chart-bar-area')
        col.appendChild(barArea)
        if (bar.value) {
          barArea.appendChild(createEl('div', 'os-chart-value', format(bar.value)))
        }
        const barEl = createEl('div', 'os-chart-bar')
        barEl.style.height = `${((bar.value || 0) / maxValue) * 100}%`
        barEl.style.minHeight = bar.value ? '4px' : '0'
        barArea.appendChild(barEl)
        col.appendChild(createEl('div', 'os-chart-label', bar.label))
        if (bar.value !== null) {
          barEl.title = `${bar.long}: ${total(bar.value)} (${signed(bar.added)})`
        }
        // A year's bar opens its months
        if (view === 'year' && bar.value) {
          col.classList.add('is-clickable')
          barEl.title += ' · Show months'
          barEl.addEventListener('click', () => {
            view = 'month'
            year = bar.year
            render()
          })
        }
      })
    }
    render()
  }

  // ===== SESSIONS =====
  // Sessions are worked out from the playback stretches: playing with no
  // break longer than the session break (30 minutes unless changed in the
  // settings) is one session, however long each video is or wherever you
  // stopped in it. An O counts toward the session it happens in, or one
  // that ended at most 10 minutes before.
  //
  // A session lists only the videos Stash counted as watched in it (a play
  // in its play history during the session) or that got an O, and its time
  // watched is theirs alone; a session with nothing listed isn't shown.
  const DEFAULT_SESSION_BREAK_MINUTES = 30
  const SESSION_O_GRACE_MS = 10 * 60 * 1000
  // Leeway for a play Stash logs a little before or after its stretch
  const SESSION_PLAY_GRACE_MS = 5 * 60 * 1000
  const SESSIONS_PER_PAGE = 5
  const SHOW_RECENT_SESSIONS = false
  const SESSION_MIN_STRETCH_SECONDS = 5
  // Only sessions with at least this many videos are shown (a setting).
  // The others still count toward watch time and Content Viewed.
  const DEFAULT_SESSION_MIN_VIDEOS = 1
  let sessionMinVideos = DEFAULT_SESSION_MIN_VIDEOS
  const isShownSession = (session) => session.videos.size >= sessionMinVideos
  // Whether each video's time watched is shown in Sessions and Content
  // Viewed (a setting, off by default). Session totals always show.
  let showWatchedTime = false

  // scenes need their play history (addPlayHistory), to tell which videos
  // Stash counted as watched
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
      // next one before O Stats read the scene from the player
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
    // own after another ended and played a bit before you watched it
    // properly later. Parts after it are resuming, so they're kept.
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
      // added up
      session.videos = new Map()
      session.viewings.forEach((viewing) => {
        const video = session.videos.get(viewing.sceneId)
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

  // "9:42pm", or "21:42" with a 24-hour clock (from Stash's language). A
  // range drops the first am/pm when both match: "9:42–11:15pm"
  function formatClock(date) {
    const hour = date.getHours()
    const minute = String(date.getMinutes()).padStart(2, '0')
    if (uses24HourClock) return `${String(hour).padStart(2, '0')}:${minute}`
    return `${hour % 12 || 12}:${minute}${hour < 12 ? 'am' : 'pm'}`
  }

  function formatClockRange(start, end) {
    const from = formatClock(start)
    const to = formatClock(end)
    if (uses24HourClock) return `${from}–${to}`
    return from.slice(-2) === to.slice(-2)
      ? `${from.slice(0, -2)}–${to}`
      : `${from}–${to}`
  }

  // "Today", "Yesterday", "Fri, Oct 31" (with the year if not this year)
  function formatSessionDay(date) {
    const today = getTodayDate()
    const day = getLocalDateString(date)
    const yesterday = new Date()
    yesterday.setDate(yesterday.getDate() - 1)
    if (day === today) return 'Today'
    if (day === getLocalDateString(yesterday)) return 'Yesterday'
    return date.toLocaleDateString(locale, {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      ...(date.getFullYear() === new Date().getFullYear()
        ? {}
        : { year: 'numeric' }),
    })
  }

  // Fills the Sessions section (made in setupStats, so it keeps its place
  // while play history loads)
  function createSessionsSection(section, sessions, scenes) {
    const card = createEl('div', 'os-card os-chart os-sessions')
    card.style.setProperty('--os-accent', 'var(--os-green)')
    section.appendChild(card)

    const head = createEl('div', 'os-chart-head')
    const titleWrap = createEl('div')
    titleWrap.appendChild(createEl('h4', 'os-chart-title', 'Recent Sessions'))
    const totalEl = createEl('div', 'os-chart-total')
    titleWrap.appendChild(totalEl)
    head.appendChild(titleWrap)
    card.appendChild(head)

    if (sessions.length === 0) {
      card.appendChild(
        createEl(
          'div',
          'os-empty',
          "No sessions yet. They're recorded automatically from now on, whenever you watch in Stash's player.",
        ),
      )
      return
    }

    // This week, the average and the longest, all from watched time
    const monday = new Date()
    monday.setHours(0, 0, 0, 0)
    monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7))
    const thisWeek = sessions.filter((s) => s.startMs >= monday.getTime())
    const average =
      sessions.reduce((sum, s) => sum + s.seconds, 0) / sessions.length
    const longest = sessions.reduce((a, b) => (b.seconds > a.seconds ? b : a))
    totalEl.append(
      createEl('strong', '', String(thisWeek.length)),
      ' this week · ',
      createEl('strong', '', formatDuration(average)),
      ' on average · ',
      createEl('strong', '', formatDuration(longest.seconds)),
      ' longest',
    )

    createSessionList(card, sessions.slice().reverse(), scenes)
  }

  // Sessions as rows, each opening to the videos watched in it; shows
  // perPage at a time with a Show more button. Returns open(id), which
  // shows a session (loading more if needed), opens it and scrolls to it.
  function createSessionList(
    container,
    sessions,
    scenes,
    // showDay: off for a single day's list (On This Day), where every
    // session has the same date
    { perPage = SESSIONS_PER_PAGE, showDay = true } = {},
  ) {
    const scenesById = new Map(scenes.map((scene) => [String(scene.id), scene]))
    const plural = (n, word) =>
      `${n} ${word}${n === 1 ? '' : word === 'O' ? "'s" : 's'}`

    const list = createEl('div', 'os-session-list')
    container.appendChild(list)
    const more = createEl('button', 'os-btn os-session-more', 'Show more')
    more.type = 'button'
    container.appendChild(more)

    const rows = new Map()
    let shown = 0

    function videoItem({ scene, image, sceneId, seconds, os, time }) {
      const item = scene || image ? highlightOf({ scene, image }) : null
      const row = createEl('div', os > 0 ? 'os-video has-o' : 'os-video')
      if (item) {
        row.addEventListener('click', () =>
          window.open(item.href, '_blank', 'noopener,noreferrer'),
        )
      }
      const thumbnail = createEl('img', image ? 'is-image' : '')
      thumbnail.src = item?.cover || ''
      thumbnail.loading = 'lazy'
      thumbnail.alt = ''
      row.appendChild(thumbnail)
      const info = createEl('div', 'os-video-info')
      info.appendChild(
        createEl('div', 'os-video-title', item?.title || `Deleted scene ${sceneId}`),
      )
      info.appendChild(
        createEl(
          'div',
          'os-video-meta',
          image
            ? `${formatClock(time)} · Image`
            : !showWatchedTime
              ? formatClock(time)
              : `${formatClock(time)} · ${seconds > 0 ? `${formatWatched(seconds)} watched` : 'O only'}`,
        ),
      )
      row.appendChild(info)
      if (os > 0) {
        row.appendChild(
          createEl('span', 'os-video-emoji', os > 1 ? `💦 ${os}×` : '💦'),
        )
      }
      return row
    }

    // One video and nothing else (no image O's): a slim row linking
    // straight to it, like in Edge Stats
    function isCompact(session) {
      return session.videos.size === 1 && session.os.every((event) => !event.image)
    }

    function addCompactRow(session) {
      const wrap = createEl(
        'div',
        session.os.length > 0
          ? 'os-session-wrap is-compact has-o'
          : 'os-session-wrap is-compact',
      )
      const sceneId = [...session.videos.keys()][0]
      const scene = scenesById.get(sceneId)
      const item = scene ? highlightOf({ scene }) : null
      const row = createEl('a', 'os-session is-compact')
      if (item) openInNewTab(row, item.href)

      row.appendChild(
        createEl('span', 'os-session-time', formatClockRange(session.start, session.end)),
      )
      const thumb = createEl('img', 'os-session-thumb')
      thumb.src = item?.cover || ''
      thumb.loading = 'lazy'
      thumb.alt = ''
      row.appendChild(thumb)
      row.appendChild(
        createEl('span', 'os-session-title', item?.title || `Deleted scene ${sceneId}`),
      )
      if (showWatchedTime) {
        row.appendChild(
          createEl('span', 'os-session-watched', formatWatched(session.seconds)),
        )
      }
      const os = session.os.length
      row.appendChild(
        createEl('span', 'os-session-o', os > 1 ? `💦 ${os}×` : os ? '💦' : ''),
      )
      row.title =
        `${formatSessionDay(session.start)}, ${formatClockRange(session.start, session.end)}: ` +
        `${item?.title || 'Deleted scene'}, ${plural(os, 'O')}` +
        (showWatchedTime ? `, ${formatWatched(session.seconds)} watched` : '')

      wrap.appendChild(row)
      list.appendChild(wrap)
      rows.set(session.id, { wrap, setOpen() {} })
    }

    function addRow(session) {
      if (isCompact(session)) {
        addCompactRow(session)
        return
      }
      // Blue, like an O in Content Viewed, when the session had one
      const wrap = createEl(
        'div',
        session.os.length > 0 ? 'os-session-wrap has-o' : 'os-session-wrap',
      )
      const row = createEl('button', 'os-session')
      row.type = 'button'

      const when = createEl('div', 'os-session-when')
      if (showDay) {
        when.appendChild(createEl('div', 'os-session-day', formatSessionDay(session.start)))
      }
      when.appendChild(
        createEl(
          'div',
          showDay ? 'os-session-time' : 'os-session-time is-only',
          formatClockRange(session.start, session.end),
        ),
      )
      row.appendChild(when)

      const stats = createEl('div', 'os-session-stats')
      const addStat = (value, text) => {
        const stat = createEl('span')
        stat.append(createEl('strong', '', value), ` ${text}`)
        stats.appendChild(stat)
      }
      addStat(formatWatched(session.seconds), 'watched')
      const videoCount = session.videos.size
      addStat(String(videoCount), videoCount === 1 ? 'video' : 'videos')
      row.appendChild(stats)

      // Up to four thumbnails, then how many more
      const thumbs = createEl('div', 'os-session-thumbs')
      const sceneIds = [...session.videos.keys()]
      sceneIds.slice(0, 4).forEach((id) => {
        const scene = scenesById.get(id)
        const thumb = createEl('img')
        thumb.src = scene?.paths.screenshot || ''
        thumb.loading = 'lazy'
        thumb.alt = ''
        thumbs.appendChild(thumb)
      })
      if (sceneIds.length > 4) {
        thumbs.appendChild(createEl('span', 'os-session-extra', `+${sceneIds.length - 4}`))
      }
      row.appendChild(thumbs)
      // 💦, with 2×, 3× … for more than one
      const os = session.os.length
      row.appendChild(
        createEl('span', 'os-session-o', os > 1 ? `💦 ${os}×` : os ? '💦' : ''),
      )
      row.appendChild(createEl('span', 'os-session-chevron', '▾'))

      // Every viewing (and image O) in the order watched, so a video
      // watched again shows again; filled in when opened
      const detail = createEl('div', 'os-videos os-session-detail')
      detail.hidden = true
      function fillDetail() {
        if (detail.children.length > 0) return
        const items = session.viewings.map((viewing) => ({
          scene: scenesById.get(viewing.sceneId),
          sceneId: viewing.sceneId,
          seconds: viewing.seconds,
          os: viewing.os,
          time: new Date(viewing.firstMs),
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
      row.title = `${plural(videoCount, 'video')}, ${plural(session.os.length, 'O')}, ${formatWatched(session.seconds)} watched between ${formatClockRange(session.start, session.end)}`

      wrap.append(row, detail)
      list.appendChild(wrap)
      rows.set(session.id, { wrap, setOpen })
    }

    function showMore() {
      sessions.slice(shown, shown + perPage).forEach(addRow)
      shown = Math.min(sessions.length, shown + perPage)
      more.style.display = shown >= sessions.length ? 'none' : ''
    }
    more.addEventListener('click', showMore)
    showMore()

    return function open(id) {
      const index = sessions.findIndex((session) => session.id === id)
      if (index === -1) return
      while (shown <= index) showMore()
      const row = rows.get(id)
      row.setOpen(true)
      row.wrap.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }
  }

  // ===== CALENDARS =====
  // A calendar year as a grid: one column per week (Monday first), one
  // square per day, darker for more. Used for O's and for watch time.
  // Click a day to open it in On This Day.
  function createCalendarHeatmap(
    row,
    {
      title,
      accent,
      dayTotals,
      formatValue,
      formatTotal,
      streakLabel,
      gapLabel,
      gapNoun,
      levelSteps = null,
    },
  ) {
    const activeDayKeys = Object.keys(dayTotals)
      .filter((day) => dayTotals[day] > 0)
      .sort()
    const firstActiveDay = activeDayKeys[0] || null

    const card = createEl('div', 'os-card os-chart os-heatmap')
    card.style.setProperty('--os-accent', accent)
    row.appendChild(card)

    const head = createEl('div', 'os-chart-head')
    const titleWrap = createEl('div')
    titleWrap.appendChild(createEl('h4', 'os-chart-title', title))
    const totalEl = createEl('div', 'os-chart-total')
    titleWrap.appendChild(totalEl)
    head.appendChild(titleWrap)

    const pager = createEl('div', 'os-pager')
    const prevBtn = createEl('button', 'os-btn os-btn-icon', '‹')
    prevBtn.title = 'Previous year'
    const periodLabel = createEl('span', 'os-pager-label')
    const nextBtn = createEl('button', 'os-btn os-btn-icon', '›')
    nextBtn.title = 'Next year'
    pager.append(prevBtn, periodLabel, nextBtn)
    const actions = createEl('div', 'os-chart-actions')
    actions.appendChild(pager)
    head.appendChild(actions)
    card.appendChild(head)

    // The grid scrolls sideways on narrow screens instead of shrinking
    const scroller = createEl('div', 'os-heatmap-scroll')
    card.appendChild(scroller)

    const foot = createEl('div', 'os-heatmap-foot')
    card.appendChild(foot)

    // The year shown; starts on the current year
    let year = new Date().getFullYear()
    const firstYear = firstActiveDay
      ? parseLocalDate(firstActiveDay).getFullYear()
      : year

    prevBtn.addEventListener('click', () => {
      if (year > firstYear) {
        year--
        render()
      }
    })
    nextBtn.addEventListener('click', () => {
      if (year < new Date().getFullYear()) {
        year++
        render()
      }
    })

    // Shade 0-4: nothing, then four steps. With levelSteps (three
    // cutoffs) the steps are fixed, so one unusually big day doesn't fade
    // the rest; without, they're relative to the year's busiest day.
    function getLevel(value, maxValue) {
      if (value <= 0) return 0
      if (levelSteps) {
        const below = levelSteps.findIndex((step) => value < step)
        return below === -1 ? 4 : below + 1
      }
      return Math.min(4, Math.ceil((value / maxValue) * 4))
    }

    // The legend's tooltip for each shade, with fixed steps
    function levelRange(level) {
      if (!levelSteps) return ''
      if (level === 0) return formatValue(0)
      if (level === 1) return `Under ${formatDuration(levelSteps[0])}`
      if (level === 4) return `${formatDuration(levelSteps[2])} or more`
      return `${formatDuration(levelSteps[level - 2])}–${formatDuration(levelSteps[level - 1])}`
    }

    function formatDayLong(date) {
      return date.toLocaleDateString(locale, {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        year: 'numeric',
      })
    }

    function plural(n, word) {
      return `${n} ${word}${n === 1 ? '' : 's'}`
    }

    const dayMs = 1000 * 60 * 60 * 24
    const daysBetween = (a, b) =>
      Math.round((parseLocalDate(b) - parseLocalDate(a)) / dayMs)

    // Longest run of days with nothing, all time. Counting starts at the
    // first active day ever, so the days before it don't count. The run that
    // is still going (since the last active day) counts up to and including
    // today.
    function getLongestGap(todayStr) {
      if (!firstActiveDay) return null

      let longest = { days: 0, from: null, to: null }
      for (let i = 1; i < activeDayKeys.length; i++) {
        const gap = daysBetween(activeDayKeys[i - 1], activeDayKeys[i]) - 1
        if (gap > longest.days) {
          longest = {
            days: gap,
            from: activeDayKeys[i - 1],
            to: activeDayKeys[i],
          }
        }
      }

      const lastActiveDay = activeDayKeys[activeDayKeys.length - 1]
      const sinceLast = daysBetween(lastActiveDay, todayStr)
      if (lastActiveDay !== todayStr && sinceLast > longest.days) {
        longest = { days: sinceLast, from: lastActiveDay, to: null }
      }
      return longest
    }

    function render() {
      const now = new Date()
      const todayStr = getLocalDateString(now)
      const thisYear = now.getFullYear()

      // Monday on or before Jan 1 through the Sunday on or after Dec 31
      const jan1 = new Date(year, 0, 1)
      const start = new Date(jan1)
      start.setDate(1 - ((jan1.getDay() + 6) % 7))
      const dec31 = new Date(year, 11, 31)
      const end = new Date(dec31)
      end.setDate(31 + ((7 - dec31.getDay()) % 7))
      const weeks = Math.round((end - start) / (dayMs * 7)) + 1

      const days = []
      for (let i = 0; i < weeks * 7; i++) {
        const date = new Date(start)
        date.setDate(start.getDate() + i)
        const key = getLocalDateString(date)
        days.push({
          date,
          key,
          value: dayTotals[key] || 0,
          isOutside: date.getFullYear() !== year,
          isFuture: key > todayStr,
          isToday: key === todayStr,
        })
      }

      periodLabel.innerText = String(year)
      prevBtn.disabled = year <= firstYear
      nextBtn.disabled = year >= thisYear

      const yearDays = days.filter((day) => !day.isOutside && !day.isFuture)
      const total = yearDays.reduce((sum, day) => sum + day.value, 0)
      totalEl.innerHTML = ''
      totalEl.append(createEl('strong', '', formatTotal(total)), ` in ${year}`)

      const maxValue = Math.max(1, ...yearDays.map((day) => day.value))

      // Grid: weekday labels, month labels across the top, then the days
      scroller.innerHTML = ''
      const grid = createEl('div', 'os-heatmap-grid')
      grid.style.setProperty('--os-weeks', weeks)
      scroller.appendChild(grid)
      // Monday first; 2024-01-01 was a Monday
      ;[0, null, 2, null, 4, null, 6].map((offset) =>
        offset === null
          ? ''
          : formatDate(new Date(2024, 0, 1 + offset), { weekday: 'short' }),
      ).forEach((label, i) => {
        const weekday = createEl('div', 'os-heatmap-weekday', label)
        weekday.style.gridRow = String(i + 2)
        grid.appendChild(weekday)
      })

      // Label the column holding the 1st of each month
      for (let month = 0; month < 12; month++) {
        const first = new Date(year, month, 1)
        const week = Math.floor(Math.round((first - start) / dayMs) / 7)
        const monthLabel = createEl(
          'div',
          'os-heatmap-month',
          first.toLocaleDateString(locale, { month: 'short' }),
        )
        monthLabel.style.gridColumn = String(week + 2)
        grid.appendChild(monthLabel)
      }

      function createDayCell(day) {
        const cell = createEl('div', 'os-heatmap-cell')
        if (day.isOutside) {
          // Days from the neighbouring years in the first and last week
          cell.classList.add('is-outside')
        } else if (day.isFuture) {
          // Rest of the year still shows, as empty days
          cell.classList.add('is-future')
          cell.dataset.level = '0'
          cell.title = formatDayLong(day.date)
        } else {
          cell.dataset.level = String(getLevel(day.value, maxValue))
          cell.title = `${formatDayLong(day.date)}: ${formatValue(day.value)}`
          cell.addEventListener('click', () => openDayInOnThisDay(day.key))
        }
        if (day.isToday) cell.classList.add('is-today')
        return cell
      }

      let todayCell = null
      days.forEach((day, i) => {
        const cell = createDayCell(day)
        cell.style.gridColumn = String(Math.floor(i / 7) + 2)
        cell.style.gridRow = String((i % 7) + 2)
        if (day.isToday) todayCell = cell
        grid.appendChild(cell)
      })

      // Side by side there isn't room for the year as one strip, so it's
      // shown as twelve small months instead (ostats.css picks which)
      const months = createEl('div', 'os-heatmap-months')
      scroller.appendChild(months)
      for (let month = 0; month < 12; month++) {
        const block = createEl('div', 'os-heatmap-mini')
        block.appendChild(
          createEl(
            'div',
            'os-heatmap-mini-title',
            new Date(year, month, 1).toLocaleDateString(locale, {
              month: 'short',
            }),
          ),
        )
        const monthGrid = createEl('div', 'os-heatmap-mini-grid')
        block.appendChild(monthGrid)
        days
          .filter((day) => !day.isOutside && day.date.getMonth() === month)
          .forEach((day, i) => {
            const cell = createDayCell(day)
            // Monday first, like the strip; the 1st sits under its weekday
            if (i === 0) {
              cell.style.gridColumnStart = String(
                ((day.date.getDay() + 6) % 7) + 1,
              )
            }
            monthGrid.appendChild(cell)
          })
        months.appendChild(block)
      }

      // On narrow screens, start with today in view (or January for
      // past years)
      scroller.scrollLeft = todayCell
        ? todayCell.offsetLeft - scroller.clientWidth / 2
        : 0

      // Footer: highlights for the year, the all-time longest gap and the
      // legend
      foot.innerHTML = ''
      const facts = createEl('div', 'os-heatmap-facts')
      foot.appendChild(facts)

      function addFact(label, value, links = []) {
        const fact = createEl('span', 'os-heatmap-fact')
        fact.appendChild(createEl('span', '', `${label} `))
        fact.appendChild(createEl('strong', '', value))
        links.forEach(([text, dayKey]) => {
          fact.append(text)
          if (!dayKey) return
          const link = createEl('span', 'os-day-link', formatShortDate(dayKey))
          link.title = 'Open in On This Day'
          link.addEventListener('click', () => openDayInOnThisDay(dayKey))
          fact.appendChild(link)
        })
        facts.appendChild(fact)
        return fact
      }

      if (total > 0) {
        // Best day (earliest if tied)
        let best = yearDays[0]
        yearDays.forEach((day) => {
          if (day.value > best.value) best = day
        })
        addFact('Best day', formatValue(best.value), [[' on ', best.key]])

        // Longest run of active days in a row, with its first and last day
        let longest = { days: 0, from: null, to: null }
        let runStart = null
        yearDays.forEach((day, i) => {
          if (day.value > 0) {
            if (runStart === null) runStart = i
            const length = i - runStart + 1
            if (length > longest.days) {
              longest = {
                days: length,
                from: yearDays[runStart].key,
                to: day.key,
              }
            }
          } else {
            runStart = null
          }
        })
        addFact(
          streakLabel,
          plural(longest.days, 'day'),
          longest.days > 1
            ? longest.to === todayStr
              ? [
                  [' since ', longest.from],
                  [' (still going)', null],
                ]
              : [
                  [' between ', longest.from],
                  [' and ', longest.to],
                ]
            : [[' on ', longest.from]],
        )
      } else {
        facts.appendChild(
          createEl('span', 'os-heatmap-fact', `Nothing in ${year}`),
        )
      }

      // All time, so it is the same whichever year is shown
      const gap = getLongestGap(todayStr)
      if (gap && gap.days > 0) {
        const fact = addFact(
          gapLabel,
          plural(gap.days, 'day'),
          gap.to
            ? [
                [' between ', gap.from],
                [' and ', gap.to],
              ]
            : [
                [' since ', gap.from],
                [' (still going)', null],
              ],
        )
        fact.title = `All time, counted from your first logged ${gapNoun} on ${formatShortDate(firstActiveDay)}`
      }

      const legend = createEl('div', 'os-heatmap-legend')
      legend.appendChild(createEl('span', '', 'Less'))
      for (let level = 0; level <= 4; level++) {
        const swatch = createEl('i', 'os-heatmap-cell')
        swatch.dataset.level = String(level)
        if (levelSteps) swatch.title = levelRange(level)
        legend.appendChild(swatch)
      }
      legend.appendChild(createEl('span', '', 'More'))
      foot.appendChild(legend)
    }

    render()
    return { card, actions }
  }

  // O's per day
  function createOHeatmap(row, oHistoryCache) {
    const plural = (n) => `${n} O${n === 1 ? '' : "'s"}`
    return createCalendarHeatmap(row, {
      title: 'O Calendar',
      accent: 'var(--os-blue)',
      dayTotals: oHistoryCache.dayTotals,
      formatValue: plural,
      formatTotal: plural,
      streakLabel: 'Longest O streak',
      gapLabel: 'Longest no-fap streak',
      gapNoun: 'O',
    })
  }

  // Watch time per day
  function createWatchHeatmap(row, watchTimeData) {
    const dayTotals = {}
    Object.keys(watchTimeData).forEach((day) => {
      dayTotals[day] = getWatchSeconds(watchTimeData[day])
    })
    return createCalendarHeatmap(row, {
      title: 'Watch Calendar',
      accent: 'var(--os-green)',
      dayTotals,
      formatValue: (seconds) =>
        seconds > 0 ? `${formatDuration(seconds)} watched` : 'Nothing watched',
      formatTotal: (total) => `${formatDuration(total)} watched`,
      // Under 15m, 15–45m, 45m–1h 30m, 1h 30m or more
      levelSteps: [15 * 60, 45 * 60, 90 * 60],
      streakLabel: 'Longest watch streak',
      gapLabel: 'Longest break',
      gapNoun: 'watch',
    })
  }

  // Stash's own numbers from its Stats page, shown in O Stats' All Time
  // and Library sections instead of Stash's rows
  async function getLibraryStats() {
    try {
      const data = await callGQL({
        query: `query {
          stats {
            scene_count
            scenes_size
            scenes_duration
            image_count
            images_size
            gallery_count
            performer_count
            studio_count
            group_count
            tag_count
            total_o_count
            total_play_duration
            total_play_count
            scenes_played
          }
        }`,
      })
      return data.stats
    } catch (e) {
      console.warn('[OStats] Failed to load library stats:', e)
      return null
    }
  }

  // Stash's totals, each with its own setting. Past a day, the play
  // duration also shows in days: "1d 17h 41m"
  function createAllTimeStats(grid, stats, settings) {
    if (!settings.hideTotalOs) {
      createStatCard(grid, {
        icon: '💦',
        value: formatNumber(stats.total_o_count),
        label: "Total O's",
        accent: 'var(--os-blue)',
      })
    }
    if (!settings.hideTotalPlays) {
      createStatCard(grid, {
        icon: '▶️',
        value: formatNumber(stats.total_play_count),
        label: 'Total Plays',
        accent: 'var(--os-amber)',
      })
    }
    if (!settings.hideTotalPlayDuration) {
      const seconds = stats.total_play_duration || 0
      createStatCard(grid, {
        icon: '🕒',
        value: formatDuration(seconds),
        label: 'Total Play Duration',
        sub: seconds >= 86400 ? formatLongDuration(seconds) : null,
        accent: 'var(--os-green)',
      })
    }
  }

  function createLibraryStats(grid, stats) {
    const tiles = [
      {
        icon: '🎞️',
        value: formatNumber(stats.scene_count),
        label: 'Scenes',
        sub: `${formatBytes(stats.scenes_size)} · ${formatLongDuration(
          stats.scenes_duration,
        )}`,
        href: '/scenes',
      },
      {
        icon: '🖼️',
        value: formatNumber(stats.image_count),
        label: 'Images',
        sub: formatBytes(stats.images_size),
        href: '/images',
      },
      {
        icon: '📚',
        value: formatNumber(stats.gallery_count),
        label: 'Galleries',
        href: '/galleries',
      },
      {
        icon: '👤',
        value: formatNumber(stats.performer_count),
        label: 'Performers',
        href: '/performers',
      },
      {
        icon: '🏢',
        value: formatNumber(stats.studio_count),
        label: 'Studios',
        href: '/studios',
      },
      {
        icon: '🗂️',
        value: formatNumber(stats.group_count),
        label: 'Groups',
        href: '/groups',
      },
      {
        icon: '🏷️',
        value: formatNumber(stats.tag_count),
        label: 'Tags',
        href: '/tags',
      },
    ]
    tiles.forEach((tile) =>
      createStatCard(grid, { ...tile, accent: 'var(--os-gray)' }),
    )
  }

  // helper to format time ago
  function formatTimeAgo(date) {
    const now = new Date()
    const diffMs = now - date
    const diffMins = Math.floor(diffMs / 60000)
    const diffHours = Math.floor(diffMs / 3600000)
    const diffDays = Math.floor(diffMs / 86400000)
    const diffMonths = Math.floor(diffDays / 30)
    const diffYears = Math.floor(diffDays / 365)

    if (diffMins < 60) {
      return `${diffMins}m ago`
    } else if (diffHours < 24) {
      return `${diffHours}h ago`
    } else if (diffDays < 30) {
      return `${diffDays}d ago`
    } else if (diffMonths < 12) {
      return `${diffMonths}mo ago`
    } else {
      return `${diffYears}y ago`
    }
  }

  // ===== CHARTS =====
  // One bar chart used by both the O's and watch time graphs. Week and
  // month views show days (click a day to open it in On This Day); the year
  // view shows months (click a month to switch to it).
  function createBarChart(
    row,
    { title, accent, dayTotals, formatValue, formatTotal },
  ) {
    const card = createEl('div', 'os-card os-chart')
    card.style.setProperty('--os-accent', accent)
    row.appendChild(card)

    // Header: title and period total on the left, view switcher on the right
    const head = createEl('div', 'os-chart-head')
    card.appendChild(head)
    const titleWrap = createEl('div')
    titleWrap.appendChild(createEl('h4', 'os-chart-title', title))
    const totalEl = createEl('div', 'os-chart-total')
    titleWrap.appendChild(totalEl)
    head.appendChild(titleWrap)

    const actions = createEl('div', 'os-chart-actions')
    head.appendChild(actions)
    const switcher = createEl('div', 'os-segmented')
    actions.appendChild(switcher)
    const viewButtons = {}
    ;[
      ['week', 'Week'],
      ['month', 'Month'],
      ['year', 'Year'],
    ].forEach(([view, label]) => {
      const btn = createEl('button', '', label)
      btn.type = 'button'
      btn.addEventListener('click', () => {
        offset = 0
        renderChart(view)
      })
      switcher.appendChild(btn)
      viewButtons[view] = btn
    })

    const plot = createEl('div', 'os-chart-plot')
    card.appendChild(plot)

    // Footer: previous / period label / next
    const foot = createEl('div', 'os-chart-foot')
    const pager = createEl('div', 'os-pager')
    const prevBtn = createEl('button', 'os-btn os-btn-icon', '‹')
    prevBtn.title = 'Previous'
    const periodLabel = createEl('span', 'os-pager-label')
    const nextBtn = createEl('button', 'os-btn os-btn-icon', '›')
    nextBtn.title = 'Next'
    pager.append(prevBtn, periodLabel, nextBtn)
    foot.appendChild(pager)
    card.appendChild(foot)

    let currentView = 'week'
    // 0 = the current week/month/year, -1 = the one before, etc.
    let offset = 0

    prevBtn.addEventListener('click', () => {
      offset--
      renderChart(currentView)
    })
    nextBtn.addEventListener('click', () => {
      if (offset < 0) {
        offset++
        renderChart(currentView)
      }
    })

    function getPeriodData(view) {
      const now = new Date()
      const todayStr = getLocalDateString(now)
      const data = []
      let label = ''
      let totalText = ''

      if (view === 'week') {
        // Monday of the selected week
        const dayOfWeek = now.getDay()
        const diff = dayOfWeek === 0 ? -6 : 1 - dayOfWeek
        const monday = new Date(now)
        monday.setDate(now.getDate() + diff + offset * 7)
        monday.setHours(0, 0, 0, 0)
        const sunday = new Date(monday)
        sunday.setDate(monday.getDate() + 6)
        const short = { month: 'short', day: 'numeric' }
        label = `${monday.toLocaleDateString(locale, short)} – ${sunday.toLocaleDateString(locale, short)}`
        totalText = offset === 0 ? 'this week' : `for ${label}`

        for (let i = 0; i < 7; i++) {
          const date = new Date(monday)
          date.setDate(monday.getDate() + i)
          const dayStr = getLocalDateString(date)
          data.push({
            key: dayStr,
            value: dayTotals[dayStr] || 0,
            label: `${date.toLocaleDateString(locale, { weekday: 'short' })} ${date.getDate()}`,
            isCurrent: dayStr === todayStr,
          })
        }
      } else if (view === 'month') {
        const target = new Date(now.getFullYear(), now.getMonth() + offset, 1)
        const daysInMonth = new Date(
          target.getFullYear(),
          target.getMonth() + 1,
          0,
        ).getDate()
        label = target.toLocaleDateString(locale, {
          month: 'long',
          year: 'numeric',
        })
        totalText = offset === 0 ? 'this month' : `in ${label}`

        for (let i = 1; i <= daysInMonth; i++) {
          const dayStr = getLocalDateString(
            new Date(target.getFullYear(), target.getMonth(), i),
          )
          data.push({
            key: dayStr,
            value: dayTotals[dayStr] || 0,
            label: String(i),
            isCurrent: dayStr === todayStr,
          })
        }
      } else {
        const targetYear = now.getFullYear() + offset
        const monthTotals = new Array(12).fill(0)
        Object.keys(dayTotals).forEach((dayStr) => {
          const date = parseLocalDate(dayStr)
          if (date.getFullYear() === targetYear) {
            monthTotals[date.getMonth()] += dayTotals[dayStr]
          }
        })
        label = String(targetYear)
        totalText = offset === 0 ? 'this year' : `in ${label}`

        for (let i = 0; i < 12; i++) {
          data.push({
            key: `${targetYear}-${i}`,
            month: i,
            year: targetYear,
            value: monthTotals[i],
            label: new Date(targetYear, i, 1).toLocaleDateString(locale, {
              month: 'short',
            }),
            isCurrent: offset === 0 && i === now.getMonth(),
          })
        }
      }

      return { data, label, totalText }
    }

    function renderChart(view) {
      currentView = view
      Object.keys(viewButtons).forEach((key) => {
        viewButtons[key].classList.toggle('is-active', key === view)
      })

      const { data, label, totalText } = getPeriodData(view)
      periodLabel.innerText = label
      nextBtn.disabled = offset >= 0

      const total = data.reduce((sum, item) => sum + item.value, 0)
      totalEl.innerHTML = ''
      const strong = createEl('strong', '', formatTotal(total))
      totalEl.append(strong, ` ${totalText}`)

      const maxValue = Math.max(1, ...data.map((item) => item.value))

      plot.innerHTML = ''
      plot.classList.toggle('is-dense', data.length > 12)

      const grid = createEl('div', 'os-chart-grid')
      for (let i = 0; i < 4; i++) grid.appendChild(createEl('span'))
      plot.appendChild(grid)

      // The busiest bar (the first, if tied) keeps its number when the
      // month view is too narrow to show them all (see ostats.css)
      const peak = data.find(
        (item) => item.value > 0 && item.value === maxValue,
      )

      data.forEach((item) => {
        const col = createEl('div', 'os-chart-col')
        if (item.isCurrent) col.classList.add('is-current')
        if (item === peak) col.classList.add('is-peak')
        plot.appendChild(col)

        const barArea = createEl('div', 'os-chart-bar-area')
        col.appendChild(barArea)

        if (item.value > 0) {
          barArea.appendChild(
            createEl('div', 'os-chart-value', formatValue(item.value)),
          )
        }
        const bar = createEl('div', 'os-chart-bar')
        bar.style.height = `${(item.value / maxValue) * 100}%`
        bar.style.minHeight = item.value > 0 ? '4px' : '0'
        barArea.appendChild(bar)

        col.appendChild(createEl('div', 'os-chart-label', item.label))

        if (item.value > 0) {
          col.classList.add('is-clickable')
          if (view === 'year') {
            bar.title = `Show ${item.label} ${item.year}`
            bar.addEventListener('click', () => {
              // Switch to the month view for the clicked month
              const now = new Date()
              offset =
                (item.year - now.getFullYear()) * 12 +
                (item.month - now.getMonth())
              renderChart('month')
            })
          } else {
            bar.title = 'Open in On This Day'
            bar.addEventListener('click', () => openDayInOnThisDay(item.key))
          }
        }
      })
    }

    renderChart('week')
    return { card, actions }
  }

  // O's per day
  async function createWeeklyBarChart(row, scenes, oHistoryCache) {
    return createBarChart(row, {
      title: "O's",
      accent: 'var(--os-blue)',
      dayTotals: oHistoryCache.dayTotals,
      formatValue: (value) => String(value),
      formatTotal: (total) => `${total} O${total === 1 ? '' : "'s"}`,
    })
  }

  // Watch time per day
  async function createWatchTimeBarChart(row, watchTimeData) {
    const dayTotals = {}
    Object.keys(watchTimeData).forEach((day) => {
      dayTotals[day] = getWatchSeconds(watchTimeData[day])
    })

    return createBarChart(row, {
      title: 'Watch Time',
      accent: 'var(--os-green)',
      dayTotals,
      formatValue: formatDuration,
      formatTotal: (total) => `${formatDuration(total)} watched`,
    })
  }

  // The O and watch time versions of a chart or calendar, stacked or side
  // by side. The toggle sits on the O card and its choice is remembered
  // under storageKey; when one of the two is hidden the other is shown on
  // its own, with no toggle.
  const SIDE_BY_SIDE_ICON = `<svg viewBox="0 0 16 16" width="16" height="16"
    fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
    <rect x="1.75" y="2.75" width="5.25" height="10.5" rx="1.5" />
    <rect x="9" y="2.75" width="5.25" height="10.5" rx="1.5" />
  </svg>`

  async function createChartPair(parent, { storageKey, createO, createWatch }) {
    if (!createO || !createWatch) {
      if (createO) await createO(parent)
      if (createWatch) await createWatch(parent)
      return
    }

    const pair = createEl('div', 'os-pair')
    parent.appendChild(pair)
    const { actions } = await createO(pair)
    await createWatch(pair)

    const toggle = createEl('button', 'os-btn os-btn-icon os-pair-toggle')
    toggle.type = 'button'
    toggle.innerHTML = SIDE_BY_SIDE_ICON
    function setSideBySide(on) {
      pair.classList.toggle('is-side-by-side', on)
      toggle.setAttribute('aria-pressed', String(on))
      toggle.title = on ? 'Show stacked' : 'Show side by side'
      toggle.setAttribute('aria-label', toggle.title)
    }
    toggle.addEventListener('click', () => {
      const on = !pair.classList.contains('is-side-by-side')
      setSideBySide(on)
      saveLayoutChoice(storageKey, on)
    })
    setSideBySide(loadLayoutChoice(storageKey))
    actions.appendChild(toggle)
  }

  async function createOnThisDaySection(
    row,
    scenes,
    oHistoryCache,
    options = {},
  ) {
    const {
      watchTimeData = {},
      hideStats = false,
      hideTimelineOs = false,
      showTimelineWatches = false,
      sessions = [],
      hideSessionBars = false,
      playback = [],
    } = options

    // Time watched per scene per day, like in Sessions: only the videos
    // Stash counted as watched (each stretch counted on the day it
    // started): day -> scene id -> seconds
    const watchedByDay = new Map()
    sessions.forEach((session) =>
      session.viewings.forEach((viewing) =>
        viewing.stretches.forEach((stretch) => {
          const day = getLocalDateString(new Date(stretch.startMs))
          if (!watchedByDay.has(day)) watchedByDay.set(day, new Map())
          const scenesWatched = watchedByDay.get(day)
          scenesWatched.set(
            stretch.scene,
            (scenesWatched.get(stretch.scene) || 0) + stretch.seconds,
          )
        }),
      ),
    )
    // The viewing (from Sessions) a play or O at time t belongs to
    const viewings = sessions.flatMap((session) => session.viewings)
    // (the closest, when two are near each other)
    function viewingOf(sceneId, t) {
      const distance = (viewing) =>
        Math.max(viewing.firstMs - t, t - viewing.lastMs, 0)
      return viewings
        .filter(
          (viewing) =>
            viewing.sceneId === sceneId &&
            distance(viewing) <= SESSION_PLAY_GRACE_MS,
        )
        .sort((a, b) => distance(a) - distance(b))[0]
    }

    // Days from before playback was saved only have their total
    const playbackDays = new Set(
      playback.map((stretch) =>
        getLocalDateString(new Date(stretch.start * 1000)),
      ),
    )
    function getDayWatchSeconds(day) {
      if (!playbackDays.has(day)) return getWatchSeconds(watchTimeData[day])
      let seconds = 0
      watchedByDay.get(day)?.forEach((s) => (seconds += s))
      return seconds
    }

    // Plays by day, built once instead of on every day change
    const playDayMap = new Map()
    scenes.forEach((scene) => {
      scene.play_history.forEach((timestamp) => {
        const time = new Date(timestamp)
        if (isNaN(time.getTime())) return
        const day = getLocalDateString(time)
        if (!playDayMap.has(day)) playDayMap.set(day, [])
        playDayMap.get(day).push({ scene, time })
      })
    })
    // Create main container
    const mainContainer = createEl('div', 'os-card os-otd')
    mainContainer.id = 'on-this-day-section'
    row.innerHTML = ''
    row.appendChild(mainContainer)

    // Track selected day offset (0 = today, -1 = yesterday, etc.)
    let selectedDayOffset = 0
    // Whether the Content Viewed list is expanded, remembered in this browser
    let isExpanded = loadLayoutChoice('ostats_content_list_expanded')
    let sessionsExpanded = loadLayoutChoice('ostats_sessions_list_expanded')

    // Function to render the day
    async function renderDay(dayOffset) {
      selectedDayOffset = dayOffset
      const now = new Date()
      const targetDate = new Date(now)
      targetDate.setDate(now.getDate() + dayOffset)
      const targetDay = getLocalDateString(targetDate) // YYYY-MM-DD format

      // The day's O's, oldest first
      const dayOs = (oHistoryCache.dayMap.get(targetDay) || [])
        .map(({ scene, time }) => ({ scene, time }))
        .sort((a, b) => a.time - b.time)
      // The day's image O's; none with Hide Image O's
      const dayImageOs = (oHistoryCache.imageDayMap.get(targetDay) || [])
        .slice()
        .sort((a, b) => a.time - b.time)

      // Everything watched that day: each O, plus plays that aren't part of
      // the same viewing (like in Sessions) as an O or another play of the
      // same scene, so watching it again shows again. Without playback,
      // as on older days, that's within 30 minutes of one.
      const daySceneEvents = dayOs.map(({ scene, time }) => ({
        scene,
        time,
        hasO: true,
      }))
      const NEARBY_MS = 30 * 60 * 1000
      const sameViewing = (sceneId, a, b) => {
        const viewingA = viewingOf(sceneId, a.getTime())
        const viewingB = viewingOf(sceneId, b.getTime())
        if (viewingA && viewingB) return viewingA === viewingB
        return Math.abs(a - b) < NEARBY_MS
      }
      ;(playDayMap.get(targetDay) || [])
        .slice()
        .sort((a, b) => a.time - b.time)
        .forEach(({ scene, time }) => {
          const isNearby = daySceneEvents.some(
            (event) =>
              event.scene.id === scene.id &&
              sameViewing(String(scene.id), event.time, time),
          )
          if (!isNearby) daySceneEvents.push({ scene, time, hasO: false })
        })
      daySceneEvents.sort((a, b) => a.time - b.time)

      // Clear container
      mainContainer.innerHTML = ''
      const isToday = dayOffset === 0

      // Header: the date on the left, day navigation on the right
      const header = createEl('div', 'os-otd-head')
      mainContainer.appendChild(header)

      const dateWrap = createEl('div')
      dateWrap.appendChild(
        createEl(
          'div',
          'os-otd-date',
          isToday
            ? 'Today'
            : targetDate.toLocaleDateString(locale, {
                month: 'long',
                day: 'numeric',
                year: 'numeric',
              }),
        ),
      )
      dateWrap.appendChild(
        createEl(
          'div',
          'os-otd-weekday',
          isToday
            ? targetDate.toLocaleDateString(locale, {
                weekday: 'long',
                month: 'long',
                day: 'numeric',
              })
            : targetDate.toLocaleDateString(locale, { weekday: 'long' }),
        ),
      )
      header.appendChild(dateWrap)

      const pager = createEl('div', 'os-pager')
      const prevDayBtn = createEl('button', 'os-btn os-btn-icon', '‹')
      prevDayBtn.title = 'Previous day'
      // Shows the day being viewed; click to jump back to today
      const todayBtn = createEl(
        'button',
        'os-btn',
        targetDate.toLocaleDateString(locale, {
          month: 'short',
          day: 'numeric',
          year: 'numeric',
        }),
      )
      todayBtn.title = isToday ? 'Showing today' : 'Back to today'
      const nextDayBtn = createEl('button', 'os-btn os-btn-icon', '›')
      nextDayBtn.title = 'Next day'
      nextDayBtn.disabled = dayOffset >= 0
      pager.append(prevDayBtn, todayBtn, nextDayBtn)
      header.appendChild(pager)

      prevDayBtn.addEventListener('click', () => {
        renderDay(selectedDayOffset - 1)
      })
      todayBtn.addEventListener('click', () => {
        renderDay(0)
      })
      nextDayBtn.addEventListener('click', () => {
        if (selectedDayOffset < 0) {
          renderDay(selectedDayOffset + 1)
        }
      })

      // Content: 24-hour timeline on the left, video list on the right
      const contentContainer = createEl('div', 'os-otd-body')
      mainContainer.appendChild(contentContainer)

      // Left side: 24-hour timeline
      const timelineContainer = createEl('div')
      contentContainer.appendChild(timelineContainer)

      const timelineHead = createEl('div', 'os-panel-head')
      timelineHead.appendChild(createEl('h5', 'os-panel-title', 'Timeline'))
      timelineContainer.appendChild(timelineHead)

      // Timeline visualization. Everything is placed inside an inner track
      // with some padding so markers at midnight aren't cut off.
      const timelineBox = createEl('div', 'os-timeline')
      timelineBox.style.height = '400px'
      timelineContainer.appendChild(timelineBox)
      const timelineViz = createEl('div')
      Object.assign(timelineViz.style, {
        position: 'absolute',
        left: '0',
        right: '0',
        top: '16px',
        bottom: '16px',
      })
      timelineBox.appendChild(timelineViz)

      // Daytime / evening shading (6am-6pm is lighter)
      const dayShade = createEl('div')
      Object.assign(dayShade.style, {
        position: 'absolute',
        left: '0',
        right: '0',
        top: '25%',
        height: '50%',
        background: 'rgba(255, 255, 255, 0.03)',
        pointerEvents: 'none',
      })
      timelineViz.appendChild(dayShade)

      // Center vertical line
      const centerLine = createEl('div')
      Object.assign(centerLine.style, {
        position: 'absolute',
        left: '50%',
        top: '-16px',
        bottom: '-16px',
        width: '2px',
        background: 'rgba(255, 255, 255, 0.1)',
        transform: 'translateX(-50%)',
      })
      timelineViz.appendChild(centerLine)

      // Sessions as bars along the center line, from start to end (cut off
      // at midnight); click one to open it in Sessions
      const dayStartMs = new Date(
        targetDate.getFullYear(),
        targetDate.getMonth(),
        targetDate.getDate(),
      ).getTime()
      const dayEndMs = new Date(
        targetDate.getFullYear(),
        targetDate.getMonth(),
        targetDate.getDate() + 1,
      ).getTime()
      // Where a time goes, by the clock like the hour labels and markers,
      // so a day when the clocks change (23 or 25 hours long) lines up
      function clockPercent(ms) {
        if (ms >= dayEndMs) return 100
        const time = new Date(Math.max(ms, dayStartMs))
        const minutes =
          time.getHours() * 60 + time.getMinutes() + time.getSeconds() / 60
        return (minutes / (24 * 60)) * 100
      }
      const sessionMarkers = []
      // The day's sessions, listed under the timeline; opened from there
      const daySessions = hideSessionBars
        ? []
        : sessions.filter(
            (s) =>
              isShownSession(s) &&
              s.startMs < dayEndMs &&
              s.endMs >= dayStartMs,
          )
      let openSession = null
      daySessions.forEach((session) => {
          const from = clockPercent(session.startMs)
          const to = Math.max(from, clockPercent(session.endMs))
          const bar = createEl(
            'div',
            session.os.length > 0 ? 'os-session-bar has-o' : 'os-session-bar',
          )
          // The bar is thin and the hour labels sit on top of it, so a
          // wider, invisible area above them takes the hover and clicks
          const hitArea = createEl('div', 'os-session-hit')
          // Placed by their middle, so a short session made taller by the
          // minimum height grows evenly around its marker
          ;[hitArea, bar].forEach((el) => {
            el.style.top = `${(from + to) / 2}%`
            el.style.height = `${to - from}%`
          })
          const videos = session.videos.size
          const title =
            `${formatClockRange(session.start, session.end)} · ` +
            `${videos} video${videos === 1 ? '' : 's'} · ` +
            `${formatWatched(session.seconds)} watched · ` +
            `${session.os.length} O${session.os.length === 1 ? '' : "'s"}`
          hitArea.title = title
          hitArea.classList.add('is-clickable')
          hitArea.addEventListener('click', () => openSession?.(session.id))
          timelineViz.append(hitArea, bar)
          // A green marker from the middle of the bar, with the markers
          // below, so it's easy to spot
          const sessionScenes = [...session.videos.keys()]
            .map((id) => scenes.find((scene) => String(scene.id) === id))
            .filter(Boolean)
          sessionMarkers.push({
            time: new Date((session.startMs + session.endMs) / 2),
            percent: (from + to) / 2,
            session,
            scene: sessionScenes[0],
            sessionScenes,
            title,
            bar,
          })
        })

      // Hour markers (every 3 hours) with faint guide lines
      for (let hour = 0; hour <= 24; hour += 3) {
        const top = `${(hour / 24) * 100}%`

        if (hour > 0 && hour < 24) {
          const guide = createEl('div')
          Object.assign(guide.style, {
            position: 'absolute',
            left: '0',
            right: '0',
            top,
            borderTop: '1px dashed rgba(255, 255, 255, 0.05)',
          })
          timelineViz.appendChild(guide)
        }

        let displayHour = hour % 12
        displayHour = displayHour === 0 ? 12 : displayHour
        const ampm = hour < 12 || hour === 24 ? 'am' : 'pm'
        const hourLabel = createEl(
          'span',
          '',
          uses24HourClock
            ? `${String(hour).padStart(2, '0')}:00`
            : `${displayHour}${ampm}`,
        )
        Object.assign(hourLabel.style, {
          // At the left edge, clear of the session bars and the markers
          position: 'absolute',
          left: '8px',
          top,
          transform: 'translateY(-50%)',
          fontSize: '0.72rem',
          fontWeight: hour === 0 || hour === 12 || hour === 24 ? '700' : '500',
          color: 'var(--os-muted)',
          background: 'rgba(20, 26, 32, 0.9)',
          padding: '1px 6px',
          borderRadius: '999px',
          zIndex: '6',
          // Clicks go through to a session bar underneath
          pointerEvents: 'none',
        })
        timelineViz.appendChild(hourLabel)
      }

      // Timeline markers: blue for O's (on scenes and images), gray for
      // watches without an O, green for sessions. All are sorted together
      // so they alternate sides by time.
      const timelineEvents = [
        ...sessionMarkers,
        ...(hideTimelineOs
          ? []
          : dayOs.map((o) => ({ time: o.time, scene: o.scene, isO: true }))),
        ...(hideTimelineOs
          ? []
          : dayImageOs.map((o) => ({
              time: o.time,
              image: o.image,
              isO: true,
            }))),
        ...(showTimelineWatches
          ? daySceneEvents
              .filter((event) => !event.hasO)
              .map((event) => ({
                time: event.time,
                scene: event.scene,
                isO: false,
              }))
          : []),
      ].sort((a, b) => a.time - b.time)

      timelineEvents.forEach((event, index) => {
        const color = event.session
          ? 'var(--os-green)'
          : event.isO
            ? 'var(--os-blue)'
            : 'var(--os-gray)'
        const glow = event.session
          ? 'rgba(52, 195, 143, 0.55)'
          : event.isO
            ? 'rgba(76, 141, 255, 0.55)'
            : 'rgba(138, 148, 166, 0.45)'
        // A session shows its first video
        const item = event.scene || event.image ? highlightOf(event) : null
        const hour = event.time.getHours()
        const minute = event.time.getMinutes()
        const timePercent =
          event.percent ?? ((hour * 60 + minute) / (24 * 60)) * 100
        const onRight = index % 2 === 0

        // Connector line from center to marker
        const connector = createEl('div')
        Object.assign(connector.style, {
          position: 'absolute',
          left: '50%',
          top: `${timePercent}%`,
          width: '30px',
          height: '2px',
          background: color,
          transform: onRight
            ? 'translateY(-50%)'
            : 'translateY(-50%) translateX(-100%)',
          zIndex: event.isO ? '5' : '4',
        })
        timelineViz.appendChild(connector)

        const marker = createEl('div')
        Object.assign(marker.style, {
          position: 'absolute',
          left: onRight ? 'calc(50% + 30px)' : 'calc(50% - 48px)',
          top: `calc(${timePercent}% - 9px)`,
          width: '18px',
          height: '18px',
          background: color,
          borderRadius: '50%',
          border: '2px solid rgba(255, 255, 255, 0.9)',
          cursor: 'pointer',
          zIndex: event.isO ? '10' : '9',
          boxShadow: `0 0 0 3px ${glow.replace(/[\d.]+\)$/, '0.18)')}`,
          transition: 'transform 0.15s, box-shadow 0.15s',
        })

        const note = event.image ? ' (image)' : event.isO ? '' : ' (watched)'
        marker.title = event.session
          ? `Session ${event.title}`
          : `${formatClock(event.time)} - ${item.title}${note}`

        // Thumbnail preview shown on hover, on the same side as the marker
        const thumbnailPreview = createEl('div')
        Object.assign(thumbnailPreview.style, {
          position: 'absolute',
          top: `calc(${timePercent}% - 34px)`,
          left: onRight ? 'calc(50% + 58px)' : 'calc(50% - 178px)',
          width: '120px',
          height: '67.5px',
          display: 'none',
          zIndex: '100',
          pointerEvents: 'none',
          border: `2px solid ${color}`,
          borderRadius: '8px',
          boxShadow: '0 8px 24px rgba(0, 0, 0, 0.6)',
          overflow: 'hidden',
          background: '#000',
        })
        // A session shows up to 4 of its videos, in a grid
        const covers = event.session
          ? event.sessionScenes
              .slice(0, 4)
              .map((scene) => highlightOf({ scene }).cover)
          : item
            ? [item.cover]
            : []
        if (covers.length > 1) {
          thumbnailPreview.classList.add('os-thumb-grid')
          thumbnailPreview.dataset.count = covers.length
        }
        covers.forEach((cover) => {
          const thumbnailImg = createEl('img')
          thumbnailImg.src = cover
          Object.assign(thumbnailImg.style, {
            width: '100%',
            height: '100%',
            // Images are shown whole, so portrait ones aren't cropped
            objectFit: event.image ? 'contain' : 'cover',
            display: 'block',
            minWidth: '0',
            minHeight: '0',
          })
          thumbnailPreview.appendChild(thumbnailImg)
        })
        timelineViz.appendChild(thumbnailPreview)

        marker.addEventListener('mouseenter', () => {
          marker.style.transform = 'scale(1.3)'
          marker.style.boxShadow = `0 0 0 5px ${glow}`
          if (covers.length > 0) {
            thumbnailPreview.style.display = covers.length > 1 ? 'grid' : 'block'
          }
          event.bar?.classList.add('is-hover')
        })
        marker.addEventListener('mouseleave', () => {
          marker.style.transform = 'scale(1)'
          marker.style.boxShadow = `0 0 0 3px ${glow.replace(/[\d.]+\)$/, '0.18)')}`
          thumbnailPreview.style.display = 'none'
          event.bar?.classList.remove('is-hover')
        })
        marker.addEventListener('click', () => {
          if (event.session) openSession?.(event.session.id)
          else window.open(item.href, '_blank', 'noopener,noreferrer')
        })

        timelineViz.appendChild(marker)
      })

      // Right side: everything viewed that day, scenes and image O's
      const videoListContainer = createEl('div')
      contentContainer.appendChild(videoListContainer)

      const uniqueScenes = new Set(
        daySceneEvents.map((event) => event.scene.id),
      )
      const viewedItems = [
        ...daySceneEvents,
        ...dayImageOs.map(({ image, time }) => ({ image, time, hasO: true })),
      ].sort((a, b) => a.time - b.time)

      const videoListHead = createEl('div', 'os-panel-head')
      const videoListTitle = createEl('h5', 'os-panel-title', 'Content Viewed')
      videoListTitle.appendChild(
        createEl('span', 'os-count', String(viewedItems.length)),
      )
      videoListHead.appendChild(videoListTitle)
      // Expand / Collapse, remembered in this browser
      const expandButton = createEl(
        'button',
        'os-btn',
        isExpanded ? 'Collapse ▲' : 'Expand ▼',
      )
      expandButton.addEventListener('click', () => {
        isExpanded = !isExpanded
        saveLayoutChoice('ostats_content_list_expanded', isExpanded)
        renderDay(selectedDayOffset)
      })
      videoListHead.appendChild(expandButton)
      videoListContainer.appendChild(videoListHead)

      // Expanded shows the whole list; collapsed scrolls inside a short box.
      const videoList = createEl(
        'div',
        isExpanded ? 'os-videos' : 'os-videos is-collapsed',
      )
      videoListContainer.appendChild(videoList)

      const watchTimeSeconds = getDayWatchSeconds(targetDay)

      const shownViewings = new Set()

      // Add videos and images to list
      if (viewedItems.length === 0) {
        videoList.appendChild(
          createEl('div', 'os-empty', 'Nothing viewed on this day'),
        )
      } else {
        viewedItems.forEach(({ scene, image, time, hasO }) => {
          const item = highlightOf({ scene, image })
          const videoItem = createEl(
            'div',
            hasO ? 'os-video has-o' : 'os-video',
          )
          videoItem.addEventListener('click', () => {
            window.open(item.href, '_blank', 'noopener,noreferrer')
          })
          videoList.appendChild(videoItem)

          // Images are shown whole, so portrait ones aren't cropped
          const thumbnail = createEl('img', image ? 'is-image' : '')
          thumbnail.src = item.cover
          thumbnail.loading = 'lazy'
          thumbnail.alt = ''
          videoItem.appendChild(thumbnail)

          const infoContainer = createEl('div', 'os-video-info')
          infoContainer.appendChild(
            createEl('div', 'os-video-title', item.title),
          )
          videoItem.appendChild(infoContainer)

          const timeStr = formatClock(time)

          // The time watched in this viewing, like in Sessions; shown once
          // when a viewing has more than one O or play
          let watchTimeText = image ? `${timeStr} · Image` : timeStr
          const viewing = scene && viewingOf(String(scene.id), time.getTime())
          if (showWatchedTime && viewing && !shownViewings.has(viewing)) {
            shownViewings.add(viewing)
            if (viewing.seconds >= 1) {
              watchTimeText = `${timeStr} · ${formatWatched(viewing.seconds)} watched`
            }
          }
          infoContainer.appendChild(
            createEl('div', 'os-video-meta', watchTimeText),
          )

          if (hasO) {
            videoItem.appendChild(createEl('span', 'os-video-emoji', '💦'))
          }
        })
      }

      // The day's sessions, first to last
      if (daySessions.length > 0) {
        const sessionsPanel = createEl('div', 'os-otd-sessions')
        mainContainer.appendChild(sessionsPanel)
        const sessionsHead = createEl('div', 'os-panel-head')
        const sessionsTitle = createEl('h5', 'os-panel-title', 'Sessions')
        sessionsTitle.appendChild(
          createEl('span', 'os-count', String(daySessions.length)),
        )
        sessionsHead.appendChild(sessionsTitle)
        // Like Content Viewed: room for three, scrolling for more, or all
        // of them with Expand (remembered in this browser)
        const canCollapse = daySessions.length > 3
        if (canCollapse) {
          const sessionsExpandButton = createEl(
            'button',
            'os-btn',
            sessionsExpanded ? 'Collapse ▲' : 'Expand ▼',
          )
          sessionsExpandButton.addEventListener('click', () => {
            sessionsExpanded = !sessionsExpanded
            saveLayoutChoice('ostats_sessions_list_expanded', sessionsExpanded)
            renderDay(selectedDayOffset)
          })
          sessionsHead.appendChild(sessionsExpandButton)
        }
        sessionsPanel.appendChild(sessionsHead)
        openSession = createSessionList(sessionsPanel, daySessions, scenes, {
          perPage: Infinity,
          showDay: false,
        })
        if (canCollapse && !sessionsExpanded) {
          sessionsPanel
            .querySelector('.os-session-list')
            .classList.add('is-collapsed')
        }
      }

      // Summary strip at the bottom
      const summaryContainer = createEl('div', 'os-otd-stats')
      if (hideStats) summaryContainer.style.display = 'none'
      mainContainer.appendChild(summaryContainer)

      function addSummaryStat(value, label, accent) {
        const stat = createEl('div', 'os-otd-stat')
        stat.style.setProperty('--os-accent', accent)
        stat.appendChild(createEl('div', 'os-otd-stat-value', value))
        stat.appendChild(createEl('div', 'os-otd-stat-label', label))
        summaryContainer.appendChild(stat)
      }

      addSummaryStat(dayOs.length + dayImageOs.length, "O's", 'var(--os-blue)')
      addSummaryStat(
        formatDuration(watchTimeSeconds),
        'Watch Time',
        'var(--os-green)',
      )
      addSummaryStat(uniqueScenes.size, 'Videos Watched', 'var(--os-amber)')
      if (!hideSessionBars) {
        addSummaryStat(daySessions.length, 'Sessions', 'var(--os-purple)')
      }

      // Average minutes per O for this day; only when there are O's. Image
      // O's have no watch time, so only scene O's count.
      if (dayOs.length > 0) {
        const avgMinPerO = watchTimeSeconds / 60 / dayOs.length
        let avgDisplayText = '0m'
        if (avgMinPerO > 0) {
          const avgHours = Math.floor(avgMinPerO / 60)
          const avgMins = Math.floor(avgMinPerO % 60)
          avgDisplayText =
            avgHours > 0 ? `${avgHours}h ${avgMins}m` : `${avgMins}m`
        }
        addSummaryStat(avgDisplayText, 'Avg min/O', 'var(--os-pink)')
      }
    }

    // Initial render with today
    renderDay(0)

    // Store the render function globally so graphs can trigger it
    window.onThisDayRender = renderDay
  }

  // ===== SETTINGS =====
  // ⚙ Settings on the stats page opens every setting in one place, in the
  // order of the page. They're saved as Stash's plugin settings (the same
  // ones under Settings > Plugins), so they follow you to every device.
  //
  // Each setting's key is as in ostats.yml. Settings named hide... are
  // turned around, so on always means shown.
  //   row:   the whole section on or off (a switch in its heading)
  //   cards: the section's cards as outlines: green is shown, red hidden
  //   items: a switch each; type 'number' for a number box instead
  const SETTINGS_LAYOUT = [
    {
      title: 'Everywhere',
      items: [
        {
          key: '00_hideImageOs',
          label: "Image O's",
          note: "Count O's on images in the stats. Their times are saved either way.",
        },
      ],
    },
    {
      title: 'Today & Weekly',
      row: '01_hideTopStats',
      cards: [
        { key: '02_hideTopStatsOsToday', label: "O's Today", icon: '💦' },
        { key: '04_hideTopStatsStreak', label: 'Streak', icon: '🔥' },
        { key: '04a_hideTodayWatchTime', label: 'Watch Time Today', icon: '📺' },
        { key: '04b_hideTodayVideosWatched', label: 'Videos Watched', icon: '🎞️' },
        { key: '04c_hideTodayAvgMinPerO', label: 'Avg min/O', icon: '⏱️' },
      ],
      items: [
        {
          key: '04d_hideThisWeek',
          label: 'This week in each card',
          note: "This week's totals, day-by-day bars and comparisons with other weeks.",
        },
      ],
    },
    {
      title: 'All Time & Records',
      row: '06a_hideAllTimeStats',
      cards: [
        { key: '06aa_hideTotalOs', label: "Total O's", icon: '💦' },
        { key: '06ab_hideTotalPlays', label: 'Total Plays', icon: '▶️' },
        { key: '06ac_hideTotalPlayDuration', label: 'Total Play Duration', icon: '🕒' },
        { key: '06b_hideTopStatsRecordDay', label: "Most O's in One Day", icon: '☔' },
        { key: '06c_hideTopStatsRecordSession', label: 'Most Time in One Day', icon: '⌛' },
        { key: '06d_hideTopStatsAverageMinPerO', label: 'Average min/O', icon: '⏱️' },
      ],
    },
    {
      title: 'Highlights',
      row: '07_hideSceneHighlights',
      highlights: true,
      cards: [
        { key: '08_hideSceneHighlightsMostOs', label: "Scene with Most O's" },
        { key: '09_hideSceneHighlightsLongestPlay', label: 'Longest Play Duration' },
        { key: '10_hideSceneHighlightsMostRecentO', label: 'Most Recent O' },
        { key: '11_hideSceneHighlightsOldestO', label: 'Oldest O' },
        {
          key: '11a_hideHighlightsMostOImage',
          label: "Image with Most O's",
          needsImageOs: true,
        },
      ],
    },
    {
      title: 'Graphs & Calendars',
      cards: [
        { key: '12_hideOGraph', label: 'O Graph', icon: '📊' },
        { key: '13_hideWatchTimeGraph', label: 'Watch Time Graph', icon: '📈' },
        { key: '13a_hideOCalendar', label: 'O Calendar', icon: '🗓️' },
        { key: '13b_hideWatchCalendar', label: 'Watch Calendar', icon: '📅' },
      ],
    },
    { title: 'Top Performing', row: '14_hideTopPerforming' },
    {
      title: 'On This Day',
      row: '15_hideOnThisDay',
      items: [
        {
          key: '16_hideOnThisDayTimelineOs',
          label: "O's on the timeline",
          note: 'Blue markers for each O.',
        },
        {
          key: '17_showOnThisDayTimelineWatches',
          label: 'Watches on the timeline',
          note: 'Gray markers for videos watched without an O.',
        },
        {
          key: '20_hideOnThisDayStats',
          label: 'Stats',
          note: "The day's O's, watch time, videos watched and average min/O.",
        },
      ],
    },
    {
      title: 'Sessions',
      row: '20a_hideSessions',
      rowNote: "In On This Day. They're still recorded while hidden.",
      items: [
        {
          key: '20d_showWatchedTime',
          label: 'Time watched per video',
          note: "In Sessions and Content Viewed. A session's total always shows.",
        },
        {
          key: '20b_sessionBreakMinutes',
          type: 'number',
          label: 'Break between sessions',
          unit: 'minutes',
          fallback: DEFAULT_SESSION_BREAK_MINUTES,
          note: 'How long nothing plays before a new session starts.',
        },
        {
          key: '20c_sessionMinVideos',
          type: 'number',
          label: 'Videos needed for a session',
          unit: 'videos',
          fallback: DEFAULT_SESSION_MIN_VIDEOS,
          note: 'Sessions with fewer still count toward watch time.',
        },
      ],
    },
    {
      title: 'Library',
      items: [
        {
          key: '21_showLibraryStats',
          label: 'Library',
          note: 'Scenes, images, galleries, performers, studios, groups and tags.',
        },
        {
          key: '21a_hideLibraryGrowth',
          label: 'Library Growth',
          note: 'How your library has grown, month by month.',
        },
      ],
    },
    {
      title: 'Backup',
      items: [
        {
          key: '22_hideExportImportButtons',
          label: 'Export and Import buttons',
          note: 'At the bottom of the page.',
        },
      ],
    },
  ]

  // hide... settings are turned around: on means shown
  const isHideKey = (key) => /^\d+[a-z]*_hide/.test(key)

  // The settings as Stash saved them, keys and all
  async function getRawPluginConfig() {
    const data = await callGQL({ query: 'query { configuration { plugins } }' })
    return { ...(data.configuration?.plugins?.ostats || {}) }
  }

  // Stash replaces all of a plugin's settings at once, so every save sends
  // them all. Saves go one at a time; a change made while one is going is
  // sent once it's done.
  function createSettingsSaver(config, onStatus) {
    let saving = false
    let queued = false
    async function save() {
      if (saving) {
        queued = true
        return
      }
      saving = true
      onStatus('Saving…')
      try {
        await callGQL({
          query: `mutation ($input: Map!) {
            configurePlugin(plugin_id: "ostats", input: $input)
          }`,
          variables: { input: { ...config } },
        })
        onStatus(queued ? 'Saving…' : 'Saved')
      } catch (e) {
        console.error('[OStats] Failed to save settings:', e)
        onStatus("Couldn't save. Try again.", true)
      } finally {
        saving = false
        if (queued) {
          queued = false
          save()
        }
      }
    }
    return save
  }

  // A sliding switch; onChange gets the new state
  function createSwitch(on, onChange, label) {
    const button = createEl('button', 'os-switch')
    button.type = 'button'
    button.setAttribute('role', 'switch')
    button.setAttribute('aria-label', label)
    const set = (value) => {
      on = value
      button.setAttribute('aria-checked', String(on))
    }
    set(on)
    button.addEventListener('click', () => {
      set(!on)
      onChange(on)
    })
    return { button, set }
  }

  async function openSettings() {
    if (document.querySelector('.os-settings-overlay')) return
    const overlay = createEl('div', 'os-settings os-settings-overlay')
    const dialog = createEl('div', 'os-settings-dialog')
    dialog.setAttribute('role', 'dialog')
    dialog.setAttribute('aria-label', 'O Stats settings')
    overlay.appendChild(dialog)
    document.body.appendChild(overlay)
    const bodyOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'

    const head = createEl('div', 'os-settings-head')
    const titleWrap = createEl('div')
    titleWrap.appendChild(createEl('h3', 'os-settings-title', 'Settings'))
    const status = createEl(
      'div',
      'os-settings-status',
      'Changes save as you go and show when you close this.',
    )
    titleWrap.appendChild(status)
    head.appendChild(titleWrap)
    const closeBtn = createEl('button', 'os-btn os-btn-icon', '✕')
    closeBtn.type = 'button'
    closeBtn.title = 'Close'
    head.appendChild(closeBtn)
    dialog.appendChild(head)

    const body = createEl('div', 'os-settings-body')
    body.appendChild(createEl('div', 'os-settings-loading', 'Loading…'))
    dialog.appendChild(body)

    const foot = createEl('div', 'os-settings-foot')
    const pluginsLink = createEl('a', 'os-settings-link', 'Also under Settings > Plugins')
    pluginsLink.href = '/settings?tab=plugins'
    const doneBtn = createEl('button', 'os-btn os-btn-primary', 'Done')
    doneBtn.type = 'button'
    foot.append(pluginsLink, doneBtn)
    dialog.appendChild(foot)

    let changed = false
    function close() {
      overlay.remove()
      document.body.style.overflow = bodyOverflow
      document.removeEventListener('keydown', onKey)
      // Redraw the page with the new settings
      if (changed) redrawStats()
    }
    const onKey = (e) => {
      if (e.key === 'Escape') close()
    }
    document.addEventListener('keydown', onKey)
    overlay.addEventListener('mousedown', (e) => {
      if (e.target === overlay) close()
    })
    closeBtn.addEventListener('click', close)
    doneBtn.addEventListener('click', close)

    let config
    try {
      config = await getRawPluginConfig()
    } catch (e) {
      console.error('[OStats] Failed to load settings:', e)
      body.innerHTML = ''
      body.appendChild(
        createEl('div', 'os-settings-loading', "Couldn't load the settings."),
      )
      return
    }
    const save = createSettingsSaver(config, (text, isError) => {
      status.innerText = text
      status.classList.toggle('is-error', !!isError)
    })
    // Keys whose look depends on another (cards under a section switch,
    // Image with Most O's under Image O's) are redrawn when it changes
    const refreshers = []
    const refreshAll = () => refreshers.forEach((refresh) => refresh())
    const isShown = (key) =>
      isHideKey(key) ? !config[key] : !!config[key]
    function setShown(key, shown) {
      config[key] = isHideKey(key) ? !shown : shown
      changed = true
      save()
      refreshAll()
    }

    body.innerHTML = ''
    SETTINGS_LAYOUT.forEach((group) => {
      const section = createEl('section', 'os-settings-section')
      const sectionHead = createEl('div', 'os-settings-section-head')
      const headText = createEl('div')
      headText.appendChild(createEl('h4', 'os-settings-section-title', group.title))
      if (group.rowNote) {
        headText.appendChild(createEl('div', 'os-settings-note', group.rowNote))
      }
      sectionHead.appendChild(headText)
      section.appendChild(sectionHead)
      body.appendChild(section)

      const rowShown = () => !group.row || isShown(group.row)
      if (group.row) {
        const rowState = createEl('span', 'os-settings-state')
        const toggle = createSwitch(
          isShown(group.row),
          (on) => setShown(group.row, on),
          `Show ${group.title}`,
        )
        const control = createEl('label', 'os-settings-row-switch')
        control.append(rowState, toggle.button)
        sectionHead.appendChild(control)
        refreshers.push(() => {
          rowState.innerText = rowShown() ? 'Showing' : 'Hidden'
          section.classList.toggle('is-off', !rowShown())
        })
      }

      if (group.cards) {
        const cards = createEl(
          'div',
          group.highlights ? 'os-settings-cards is-highlights' : 'os-settings-cards',
        )
        section.appendChild(cards)
        group.cards.forEach((card) => {
          const tile = createEl('button', 'os-settings-card')
          tile.type = 'button'
          if (group.highlights) {
            tile.appendChild(createEl('span', 'os-skeleton-thumb'))
          } else {
            tile.appendChild(createEl('span', 'os-skeleton-icon', card.icon))
            tile.appendChild(createEl('span', 'os-skeleton-value'))
          }
          tile.appendChild(createEl('span', 'os-settings-card-label', card.label))
          const state = createEl('span', 'os-settings-card-state')
          tile.appendChild(state)
          tile.addEventListener('click', () => setShown(card.key, !isShown(card.key)))
          cards.appendChild(tile)
          refreshers.push(() => {
            const shown = isShown(card.key)
            const unavailable = !!card.needsImageOs && !isShown('00_hideImageOs')
            tile.classList.toggle('is-on', shown && !unavailable)
            tile.classList.toggle('is-unavailable', unavailable)
            tile.disabled = unavailable || !rowShown()
            state.innerText = unavailable
              ? "Needs Image O's"
              : shown
                ? 'Showing'
                : 'Hidden'
            tile.title = unavailable
              ? "Turn on Image O's (at the top) to show this"
              : `Click to ${shown ? 'hide' : 'show'}`
          })
        })
      }

      ;(group.items || []).forEach((item) => {
        const line = createEl('div', 'os-settings-item')
        const text = createEl('div', 'os-settings-item-text')
        text.appendChild(createEl('div', 'os-settings-item-label', item.label))
        if (item.note) text.appendChild(createEl('div', 'os-settings-note', item.note))
        line.appendChild(text)
        section.appendChild(line)

        if (item.type === 'number') {
          const wrap = createEl('label', 'os-settings-number')
          const input = createEl('input')
          input.type = 'number'
          input.min = '1'
          input.step = '1'
          input.placeholder = String(item.fallback)
          input.value = Number(config[item.key]) > 0 ? String(config[item.key]) : ''
          input.setAttribute('aria-label', item.label)
          // Empty or not a positive number: back to the default
          input.addEventListener('change', () => {
            const value = Math.round(Number(input.value))
            if (value > 0) config[item.key] = value
            else delete config[item.key]
            input.value = value > 0 ? String(value) : ''
            changed = true
            save()
          })
          wrap.append(input, createEl('span', 'os-settings-unit', item.unit))
          line.appendChild(wrap)
          refreshers.push(() => (input.disabled = !rowShown()))
          return
        }

        const state = createEl('span', 'os-settings-state')
        const toggle = createSwitch(
          isShown(item.key),
          (on) => setShown(item.key, on),
          item.label,
        )
        const control = createEl('label', 'os-settings-item-switch')
        control.append(state, toggle.button)
        line.appendChild(control)
        refreshers.push(() => {
          state.innerText = isShown(item.key) ? 'Showing' : 'Hidden'
          toggle.button.disabled = !rowShown()
          line.classList.toggle('is-off', !rowShown())
        })
      })
    })
    refreshAll()
  }

  // Draw the stats page again, as with new settings
  function redrawStats() {
    const root = document.getElementById('ostats-root')
    if (!root) return
    const statsPage = root.parentElement
    root.remove()
    window.onThisDayRender = null
    setupStats(statsPage)
  }

  onPageChange((path) => {
    if (path !== '/stats') return
    const statsPage = document.querySelector('div.container-fluid div.mt-5')
    if (statsPage) setupStats(statsPage)
  })
  async function setupStats(el) {
    if (document.getElementById('ostats-root')) return

    // Stash's own rows are hidden by ostats.css; everything on the page is
    // drawn here inside one root
    const root = createEl('div', 'os')
    root.id = 'ostats-root'
    el.appendChild(root)
    // Dates and times are written in Stash's language
    await localeReady

    // Page header
    const hero = createEl('header', 'os-hero')
    const heroTitle = createEl('div', 'os-hero-title')
    heroTitle.appendChild(createEl('div', 'os-hero-mark', '💦'))
    const heroText = createEl('div')
    heroText.appendChild(createEl('h2', '', 'O Stats'))
    heroText.appendChild(
      createEl(
        'div',
        'os-hero-sub',
        new Date().toLocaleDateString(locale, {
          weekday: 'long',
          month: 'long',
          day: 'numeric',
          year: 'numeric',
        }),
      ),
    )
    heroTitle.appendChild(heroText)
    hero.appendChild(heroTitle)
    const settingsBtn = createEl('button', 'os-btn', '⚙ Settings')
    settingsBtn.type = 'button'
    settingsBtn.title = 'Choose what O Stats shows'
    settingsBtn.addEventListener('click', openSettings)
    hero.appendChild(settingsBtn)
    root.appendChild(hero)

    // Fast path: load lightweight stats data first.
    const [settings, scenes, oData, libraryStats] = await Promise.all([
      getPluginSettings(),
      getScenesWithOHistory(),
      loadOData(),
      getLibraryStats(),
    ])
    const watchTimeData = oData.watchTime
    // Image O's are always saved, and shown unless Hide Image O's is on
    const images = settings.hideImageOs ? [] : await getImagesWithOs()

    // OPTIMIZATION: Pre-process O history for faster lookups
    const oHistoryCache = buildOHistoryDayMap(
      scenes,
      getImageOEvents(images, oData.imageOHistory),
    )

    // Individual stats, skipped when their own setting is on. The whole-row
    // setting overrides these, so a hidden row never shows any of its stats.
    // Each Today card with its weekly part (unless Hide This Week is on)
    const week = settings.hideThisWeek
      ? null
      : createWeekTrends(oHistoryCache, watchTimeData)
    // Things to fill in once play history has loaded (it loads last)
    const afterPlayHistory = []
    const todayStats = settings.hideTopStats
      ? []
      : [
          [
            settings.hideTopStatsOsToday,
            (row) => createOrgasmsToday(row, scenes, oHistoryCache),
            (card) => week.addTo(card, 'os'),
          ],
          [
            settings.hideTopStatsStreak,
            (row) => createOrgasmStreak(row, scenes, oHistoryCache),
            (card) => week.addTo(card, 'oDays'),
          ],
          [
            settings.hideTodayWatchTime,
            (row) => createWatchTimeTodayStat(row, watchTimeData),
            (card) => week.addTo(card, 'watch'),
          ],
          [
            settings.hideTodayVideosWatched,
            (row) => createVideosWatchedToday(row, scenes, oHistoryCache),
            (card) => {
              // This week's count now; the days and comparisons once play
              // history has loaded
              const count = countVideosThisWeek(
                scenes,
                oHistoryCache,
                week.daysSoFar,
              )
              const countOnly = week.addTotal(
                card,
                String(count),
                ` video${count === 1 ? '' : 's'} this week`,
              )
              afterPlayHistory.push(() => {
                week.addVideos(scenes)
                countOnly.remove()
                week.addTo(card, 'videos')
              })
            },
          ],
          [
            settings.hideTodayAvgMinPerO,
            (row) => createAvgMinPerOToday(row, watchTimeData, oHistoryCache),
            (card) => week.addTo(card, 'avgMinPerO'),
          ],
        ].filter(([hidden]) => !hidden)

    const allTimeRecords = settings.hideAllTimeStats
      ? []
      : [
          [
            settings.hideTopStatsRecordDay,
            (row) => createBestOrgasmDay(row, scenes, oHistoryCache),
          ],
          [
            settings.hideTopStatsRecordSession,
            (row) => createWatchTimeToday(row, watchTimeData),
          ],
          [
            settings.hideTopStatsAverageMinPerO,
            (row) =>
              createAverageOPerMinute(
                row,
                scenes,
                watchTimeData,
                oHistoryCache,
              ),
          ],
        ].filter(([hidden]) => !hidden)

    const sceneHighlights = settings.hideSceneHighlights
      ? []
      : [
          [
            settings.hideSceneHighlightsMostOs,
            (row) => createMostOScene(row, scenes),
          ],
          [
            settings.hideSceneHighlightsLongestPlay,
            (row) => createLongestWatchedScene(row, scenes),
          ],
          [
            settings.hideSceneHighlightsMostRecentO,
            (row) => createMostRecentOScene(row, scenes, oHistoryCache),
          ],
          [
            settings.hideSceneHighlightsOldestO,
            (row) => createOldestOScene(row, scenes, oHistoryCache),
          ],
          [
            settings.hideImageOs || settings.hideHighlightsMostOImage,
            (row) => createMostOImage(row, images),
          ],
        ].filter(([hidden]) => !hidden)

    // Sections are added in page order. A hidden section is never created,
    // so the spacing between the ones that are left stays even.
    // Today's cards, one row, each with this week under today
    if (todayStats.length > 0) {
      const section = createSection(root, week ? 'Today & Weekly' : 'Today')
      const grid = createEl('div', 'os-grid os-today-grid')
      grid.style.setProperty('--os-cols', todayStats.length)
      section.appendChild(grid)
      for (const [, create, addWeek] of todayStats) {
        await create(grid)
        if (week) addWeek(grid.lastElementChild)
      }

      // Weekly toggle: shows or hides the weekly part of every card,
      // remembered in this browser (shown at first)
      if (week) {
        const toggle = createEl('button', 'os-btn os-weekly-toggle', 'Weekly')
        toggle.type = 'button'
        toggle.title = `Show this week in each card: ${week.note}`
        const setWeekly = (on) => {
          grid.classList.toggle('is-weekly-hidden', !on)
          toggle.setAttribute('aria-pressed', String(on))
        }
        toggle.addEventListener('click', () => {
          const on = grid.classList.contains('is-weekly-hidden')
          setWeekly(on)
          saveLayoutChoice('ostats_show_weekly', on)
        })
        setWeekly(loadLayoutChoice('ostats_show_weekly', true))
        section.querySelector('.os-section-head').appendChild(toggle)
      }
    }

    // Stash's totals, then the records
    const showTotals =
      libraryStats &&
      !(
        settings.hideTotalOs &&
        settings.hideTotalPlays &&
        settings.hideTotalPlayDuration
      )
    if (
      !settings.hideAllTimeStats &&
      (showTotals || allTimeRecords.length > 0)
    ) {
      const section = createSection(root, 'All Time & Records')
      const grid = createEl('div', 'os-grid os-grid-row')
      section.appendChild(grid)
      if (showTotals) createAllTimeStats(grid, libraryStats, settings)
      for (const [, create] of allTimeRecords) await create(grid)
    }

    if (sceneHighlights.length > 0) {
      const section = createSection(root, 'Highlights')
      const grid = createEl('div', 'os-highlights')
      section.appendChild(grid)
      for (const [, create] of sceneHighlights) await create(grid)
      // A highlight with nothing to show (no O's yet) adds nothing
      if (grid.children.length === 0) section.remove()
    }

    const showCharts =
      !settings.hideOGraph ||
      !settings.hideWatchTimeGraph ||
      !settings.hideOCalendar ||
      !settings.hideWatchCalendar
    if (showCharts) {
      const section = createSection(root, 'Activity')
      await createChartPair(section, {
        storageKey: 'ostats_graphs_side_by_side',
        createO:
          !settings.hideOGraph &&
          ((row) => createWeeklyBarChart(row, scenes, oHistoryCache)),
        createWatch:
          !settings.hideWatchTimeGraph &&
          ((row) => createWatchTimeBarChart(row, watchTimeData)),
      })
      await createChartPair(section, {
        storageKey: 'ostats_calendars_side_by_side',
        createO:
          !settings.hideOCalendar &&
          ((row) => createOHeatmap(row, oHistoryCache)),
        createWatch:
          !settings.hideWatchCalendar &&
          ((row) => createWatchHeatmap(row, watchTimeData)),
      })
    }

    if (!settings.hideTopPerforming) {
      const section = createSection(root, 'Top Performing')
      createTopPerforming(section, scenes)
      if (section.children.length === 1) section.remove()
    }

    let onThisDaySection = null
    if (!settings.hideOnThisDay) {
      onThisDaySection = createSection(root, 'On This Day')
      const loading = createEl(
        'div',
        'os-card os-otd-loading',
        'Loading On This Day…',
      )
      onThisDaySection.appendChild(loading)
    }

    // Sessions, from the playback stretches. The break that ends one is a
    // setting (minutes); anything that isn't a positive number uses 30.
    // So is how many videos one needs to be shown; anything that isn't a
    // positive number uses 1. They need play history (to list only the
    // videos Stash counted as watched), so they're worked out once it has
    // loaded, below.
    const sessionBreak =
      Number(settings.sessionBreakMinutes) > 0
        ? Number(settings.sessionBreakMinutes)
        : DEFAULT_SESSION_BREAK_MINUTES
    sessionMinVideos =
      Number(settings.sessionMinVideos) > 0
        ? Number(settings.sessionMinVideos)
        : DEFAULT_SESSION_MIN_VIDEOS
    showWatchedTime = !!settings.showWatchedTime
    // Recent Sessions is hidden for now; On This Day lists each day's
    let sessionsSection = null
    if (SHOW_RECENT_SESSIONS && !settings.hideSessions) {
      sessionsSection = createSection(root, 'Sessions')
      sessionsSection.appendChild(
        createEl('div', 'os-card os-otd-loading', 'Loading sessions…'),
      )
    }

    if (settings.showLibraryStats && libraryStats) {
      const section = createSection(root, 'Library')
      const grid = createEl('div', 'os-grid os-grid-compact')
      section.appendChild(grid)
      createLibraryStats(grid, libraryStats)
    }

    // Library Growth needs every scene in the library, not just the ones
    // watched, so it loads last and fills in when ready
    if (!settings.hideLibraryGrowth) {
      const section = createSection(root, 'Library Growth')
      const loading = createEl(
        'div',
        'os-card os-otd-loading',
        'Loading library growth…',
      )
      section.appendChild(loading)
      getLibraryGrowthScenes()
        .then((libraryScenes) => {
          loading.remove()
          const libraryTotals = getLibraryTotals(
            libraryScenes,
            oHistoryCache,
            watchTimeData,
            oData.libraryGrowth,
          )
          saveLibraryTotals(libraryTotals, oData.libraryGrowth)
          createLibraryGrowth(section, libraryTotals)
          // An empty library has nothing to show
          if (section.children.length === 1) section.remove()
        })
        .catch((err) => {
          console.error('[OStats] Failed loading library growth:', err)
          loading.innerText = 'Failed to load library growth.'
        })
    }

    if (!settings.hideExportImportButtons) {
      createWatchTimeExportButton(root, oHistoryCache)
    }

    // Play history is loaded after everything else, for On This Day, the
    // Videos Watched card's week and Sessions
    if (!onThisDaySection && afterPlayHistory.length === 0 && !sessionsSection) {
      return
    }
    const playHistoryLoaded = addPlayHistory(scenes)
    if (afterPlayHistory.length > 0) {
      playHistoryLoaded
        .then(() => afterPlayHistory.forEach((fill) => fill()))
        .catch((err) =>
          console.error('[OStats] Failed loading play history:', err),
        )
    }

    // Sessions first, so On This Day can show them on its timeline and
    // count its watch time the same way
    // A problem here only affects Sessions; On This Day still loads
    let sessions = []
    const sessionsReady = playHistoryLoaded
      .then(() => {
        sessions = buildSessions(
          oData.playback,
          oHistoryCache,
          sessionBreak,
          scenes,
        )
        if (!sessionsSection) return
        sessionsSection.querySelector('.os-otd-loading')?.remove()
        createSessionsSection(
          sessionsSection,
          sessions.filter(isShownSession),
          scenes,
        )
      })
      .catch((err) => {
        console.error('[OStats] Failed loading sessions:', err)
        sessions = []
        const loading = sessionsSection?.querySelector('.os-otd-loading')
        if (loading) loading.innerText = 'Failed to load sessions.'
      })
    if (!onThisDaySection) return

    const onThisDayBody = createEl('div')
    playHistoryLoaded
      .then(() => sessionsReady)
      .then(async () => {
        onThisDaySection.querySelector('.os-otd-loading')?.remove()
        onThisDaySection.appendChild(onThisDayBody)
        await createOnThisDaySection(onThisDayBody, scenes, oHistoryCache, {
          watchTimeData,
          hideStats: settings.hideOnThisDayStats,
          hideTimelineOs: settings.hideOnThisDayTimelineOs,
          showTimelineWatches: settings.showOnThisDayTimelineWatches,
          sessions,
          hideSessionBars: settings.hideSessions,
          playback: oData.playback,
        })
      })
      .catch((err) => {
        console.error('[OStats] Failed loading On This Day data:', err)
        const loading = onThisDaySection.querySelector('.os-otd-loading')
        if (loading) loading.innerText = 'Failed to load On This Day data.'
      })
  }
})()
