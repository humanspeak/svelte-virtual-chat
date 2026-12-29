<script lang="ts" generics="TMessage">
    import { flushSync, tick, untrack } from 'svelte'
    import type { SvelteVirtualChatProps, SvelteVirtualChatDebugInfo } from './types.js'
    import {
        ChatHeightCache,
        calculateOffsetForIndex,
        calculateTotalHeight,
        calculateVisibleRange,
        collectPitchChanges
    } from './virtual-chat/chatMeasurement.svelte.js'
    import { ChatLayoutPreservation } from './virtual-chat/chatLayoutPreservation.js'
    import {
        ChatScrollIntent,
        trackScrollIntent,
        type ChatScrollIntentEvent
    } from './virtual-chat/chatScrollIntent.js'
    import {
        accumulateUpwardTravel,
        decideFollowBottomAfterScroll,
        getMaxScroll,
        isViewportAtBottom,
        type ScrollGeometry
    } from './virtual-chat/chatScrollPolicy.js'
    import { ChatScrollProgressPreserver } from './virtual-chat/chatScrollProgress.js'
    import { ChatTailSwapCarry } from './virtual-chat/chatTailSwapCarry.js'
    import {
        captureVisualAnchor,
        restoreVisualAnchor,
        type VisualAnchor
    } from './virtual-chat/chatVisualAnchoring.js'

    let {
        messages,
        getMessageId,
        estimatedMessageHeight = 72,
        followBottomThresholdPx = 48,
        overscan = 6,
        renderMessage,
        header,
        footer,
        onNeedHistory,
        onFollowBottomChange,
        onDebugInfo,
        containerClass = '',
        viewportClass = '',
        viewportLabel = 'Chat messages',
        testId
    }: SvelteVirtualChatProps<TMessage> = $props()

    // ── DOM refs ────────────────────────────────────────────────────
    let viewportEl: HTMLDivElement | undefined = $state()
    let contentEl: HTMLDivElement | undefined = $state()
    let itemsEl: HTMLDivElement | undefined = $state()

    // ── Core state ──────────────────────────────────────────────────
    const heightCache = new ChatHeightCache()
    const messageIdentityTokens = new WeakMap<object, number>()
    const layoutPreservation = new ChatLayoutPreservation()
    const scrollProgressPreserver = new ChatScrollProgressPreserver()
    const tailSwapCarry = new ChatTailSwapCarry()
    const scrollIntent = new ChatScrollIntent({
        onIntentStart: () => {
            layoutPreservation.end()
            cancelDeferredFollowSnap()
        },
        onIntentEnd: () => {
            if (isFollowingBottom) {
                // The gesture is over and follow survived it (displacement
                // stayed under the threshold). Drop any directional progress
                // preservation — left active, it keeps dragging a stale
                // scroll ratio against growing content, ballooning the gap
                // and blocking every snap (#40) — then catch back up.
                scrollProgressPreserver.reset()
                // Slow discrete upward wheel ticks (one every ~250ms) each end
                // their intent before the next tick arrives. Snapping back
                // right away returns the viewport to the bottom and wipes the
                // accumulated upward travel, so such ticks never add up past
                // the threshold and the viewport stays pinned (#68). Hold the
                // snap for a short window instead: a following tick continues
                // from where the previous one left off, while a lone nudge is
                // still pulled back once the window passes.
                if (
                    upwardTravelPx > 0 &&
                    upwardTravelPx <= followBottomThresholdPx &&
                    performance.now() - lastUpwardUserScrollAt <= SLOW_SCROLL_ACCUMULATION_WINDOW_MS
                ) {
                    scheduleDeferredFollowSnap()
                    return
                }
                scheduleSnapToBottom()
            }
        }
    })
    let scrollTop = $state(0)
    let viewportHeight = $state(0)
    let headerHeight = $state(0)
    let footerHeight = $state(0)
    let anchorSentinelHeight = $state(1)
    let isFollowingBottom = $state(true)
    // Plain (non-reactive) on purpose: `scheduleSnapToBottom` reads this flag
    // and is called from effects. As `$state`, the rAF resetting it to false
    // re-triggered those effects, which re-scheduled the snap — a
    // self-perpetuating loop that forced layout + wrote scrollTop every frame
    // while following, even at idle (#41).
    let pendingSnapToBottom = false
    let pendingSmoothSnap = false
    let scrollAnimationFrame: number | null = null
    let isAnimatingToBottom = false
    let hasAnchoredToBottom = false
    // The user's real upward displacement, as opposed to the bottom gap,
    // which content growth can inflate on its own. Transition rule lives in
    // `accumulateUpwardTravel` (chatScrollPolicy).
    let upwardTravelPx = 0
    // Slow-tick accumulation (#68): when the user scrolls up in small,
    // separated wheel ticks, the snap-back at the end of each intent is
    // postponed for this long so consecutive ticks can accumulate.
    const SLOW_SCROLL_ACCUMULATION_WINDOW_MS = 600
    let lastUpwardUserScrollAt = Number.NEGATIVE_INFINITY
    let deferredFollowSnapTimer: ReturnType<typeof setTimeout> | null = null
    const cancelDeferredFollowSnap = () => {
        if (deferredFollowSnapTimer !== null) {
            clearTimeout(deferredFollowSnapTimer)
            deferredFollowSnapTimer = null
        }
    }
    const scheduleDeferredFollowSnap = () => {
        cancelDeferredFollowSnap()
        deferredFollowSnapTimer = setTimeout(() => {
            deferredFollowSnapTimer = null
            if (!isFollowingBottom || !viewportEl || scrollIntent.isActive) return
            scrollProgressPreserver.reset()
            scheduleSnapToBottom()
        }, SLOW_SCROLL_ACCUMULATION_WINDOW_MS)
    }
    let previousMessageCount = -1
    let lastMessageCountDecreaseAt = Number.NEGATIVE_INFINITY
    let nextMessageIdentityToken = 1
    let pendingAnchor: VisualAnchor | null = null
    // Endpoint signature of the messages prop as of the last `$effect.pre`
    // run — first id, last id, count are all the prepend check reads, so the
    // whole id array is not retained. Plain, not reactive: only read/written
    // inside the pre-effect.
    let prevMessagesShape: { firstId: string; lastId: string; count: number } | null = null
    // A prepend dispatch is pending for this tick. First capture wins: a
    // second prepend arriving before the dispatcher runs would capture its
    // anchor from a DOM whose scrollTop is still mid-correction.
    let pendingPrependDispatch = false
    // Whether the most recent messages-prop change was an older-history
    // prepend. Canonical invariant (referenced by the growth effect and the
    // prepend dispatcher): a prepend grows content ABOVE the reader, so the
    // pinned view must not move at all — any correction is one instant
    // write, never the smooth ease, which would visibly scroll through the
    // prepended content. Written by the pre-effect (which runs before the
    // growth effect in the same flush), read by the follow-bottom growth
    // effect to keep that ease from engaging.
    let lastMessagesChangeWasPrepend = false
    let pendingProgressPreservation = false
    let scrollMutationObserver: MutationObserver | null = null
    let tailRemovalReserve = $state(0)
    let tailRemovalReserveClearTimer: ReturnType<typeof setTimeout> | null = null
    const TAIL_SWAP_RESERVE_MS = 250

    const getMessageIdentityToken = (message: TMessage): string => {
        if ((typeof message !== 'object' && typeof message !== 'function') || message === null) {
            return `${typeof message}:${String(message)}`
        }
        const objectMessage = message
        let token = messageIdentityTokens.get(objectMessage)
        if (token === undefined) {
            token = nextMessageIdentityToken++
            messageIdentityTokens.set(objectMessage, token)
        }
        return String(token)
    }

    const syncAnchorSentinelHeight = () => {
        if (!viewportEl) {
            anchorSentinelHeight = 1
            return
        }
        const borderTopWidth = Number.parseFloat(getComputedStyle(viewportEl).borderTopWidth)
        const safeBorderTopWidth = Number.isFinite(borderTopWidth) ? borderTopWidth : 0
        anchorSentinelHeight = Math.max(1, Math.ceil(safeBorderTopWidth + 1))
    }

    const messageShape = $derived.by(() => {
        let shape = ''
        for (let i = 0; i < messages.length; i++) {
            const message = messages[i]
            shape += `${getMessageIdentityToken(message)}:${getMessageId(message)}|`
        }
        return shape
    })

    // ── Derived: total content height ───────────────────────────────
    const totalHeight = $derived.by(() => {
        void messageShape
        void heightCache.version
        return calculateTotalHeight(messages, getMessageId, heightCache, estimatedMessageHeight)
    })

    const layoutTotalHeight = $derived(totalHeight + tailRemovalReserve)

    // ── Derived: top gap for bottom-gravity ─────────────────────────
    const topGap = $derived(
        Math.max(0, viewportHeight - layoutTotalHeight - headerHeight - footerHeight)
    )

    // ── Derived: visible range ──────────────────────────────────────
    // Touching `heightCache.version` keeps this reactive to per-message
    // height changes. `totalHeight` is reused from the derivation above so
    // we don't walk the message list twice per update.
    const visibleRange = $derived.by(() => {
        void messageShape
        void heightCache.version
        return calculateVisibleRange({
            messages,
            getMessageId,
            heightCache,
            estimatedHeight: estimatedMessageHeight,
            totalHeight: layoutTotalHeight,
            scrollTop: Math.max(0, scrollTop - tailRemovalReserve),
            viewportHeight,
            headerHeight,
            footerHeight,
            overscan
        })
    })

    // ── Derived: offset for the first rendered item ─────────────────
    const startOffset = $derived.by(() => {
        void messageShape
        void heightCache.version
        return calculateOffsetForIndex(
            messages,
            visibleRange.start,
            getMessageId,
            heightCache,
            estimatedMessageHeight
        )
    })

    // ── Derived: slice of messages to render ────────────────────────
    // `messages.slice(...)` allocates a fresh array on every reactive update,
    // including pure-scroll deltas where the visible range hasn't moved. At
    // 60fps that's a throwaway array per frame. Memoize the slice and reuse
    // it when the messages reference, both bounds, AND the head/tail still
    // point at the same message instances — that catches append, prepend,
    // whole-array-replace, and consumer-side immutable mid-replace
    // (`messages = [...slice(0,i), newMsg, ...slice(i+1)]` invalidates via
    // the reference check). `messageShape` covers the `$state` proxy case
    // where a consumer replaces `messages[i]` in place without changing the
    // array reference or length.
    const EMPTY_SLICE: TMessage[] = []
    let cachedSlice: TMessage[] = []
    let cachedStart = -1
    let cachedEnd = -1
    let cachedMessagesRef: TMessage[] | null = null
    const renderedMessages = $derived.by(() => {
        void messageShape
        if (messages.length === 0) return EMPTY_SLICE
        const { start, end } = visibleRange
        const length = end - start + 1
        if (
            messages === cachedMessagesRef &&
            start === cachedStart &&
            end === cachedEnd &&
            cachedSlice.length === length &&
            cachedSlice[0] === messages[start] &&
            cachedSlice[length - 1] === messages[end]
        ) {
            return cachedSlice
        }
        cachedMessagesRef = messages
        cachedStart = start
        cachedEnd = end
        cachedSlice = messages.slice(start, end + 1)
        return cachedSlice
    })

    // ── Scroll state + anchor adapters ─────────────────────────────
    const setFollowingBottom = (next: boolean) => {
        const wasFollowing = isFollowingBottom
        isFollowingBottom = next
        if (next) {
            scrollProgressPreserver.reset()
            stopScrollMutationObserver()
        }
        if (wasFollowing !== next) {
            onFollowBottomChange?.(next)
        }
    }

    const captureViewportGeometry = (): ScrollGeometry | null => {
        if (!viewportEl) return null
        return {
            scrollTop: viewportEl.scrollTop,
            scrollHeight: viewportEl.scrollHeight,
            clientHeight: viewportEl.clientHeight
        }
    }

    const isUserScrollPreservationActive = () =>
        scrollIntent.isActive || scrollProgressPreserver.isActive(performance.now())

    /**
     * Anchor preservation applies only in the scrolled-away state, and only
     * while no user-scroll machinery owns the position. Re-evaluated at each
     * timing-distinct point (capture, sync restore, deferred restore) — the
     * state can legitimately change between them.
     */
    const canPreserveAnchor = () => !isFollowingBottom && !isUserScrollPreservationActive()

    const isAtViewportBottom = (geometry: ScrollGeometry | null = captureViewportGeometry()) => {
        if (!geometry) return true
        return isViewportAtBottom(geometry, followBottomThresholdPx)
    }

    const captureCurrentVisualAnchor = (): VisualAnchor | null => {
        if (!viewportEl || messages.length === 0) return null
        return captureVisualAnchor({
            messages,
            getMessageId,
            heightCache,
            estimatedHeight: estimatedMessageHeight,
            visibleStart: visibleRange.visibleStart,
            topGap: topGap + tailRemovalReserve,
            headerHeight,
            scrollTop: viewportEl.scrollTop
        })
    }

    const handleViewportScrollIntent = (event: ChatScrollIntentEvent) => {
        scrollIntent.mark()
        if (!event.direction) return

        const currentGeometry = captureViewportGeometry()
        if (!currentGeometry) return

        scrollProgressPreserver.recordScrollIntent({
            direction: event.direction,
            current: currentGeometry,
            now: performance.now()
        })
        scheduleScrollProgressPreservation()
    }

    const trackViewportScrollIntent = (node: HTMLElement) =>
        trackScrollIntent(node, handleViewportScrollIntent)

    // ── Keyboard scrolling ──────────────────────────────────────────
    // The viewport is focusable (tabindex) and scrolls on the standard keys.
    // Every keyboard step routes through the same intent + displacement
    // machinery as wheel/touch input, so the follow policy needs no
    // key-specific state: End snaps and follows; upward keys accumulate
    // travel and unfollow past the threshold; downward keys at the bottom
    // never unfollow (travel only counts upward movement).
    const handleViewportKeydown = (event: KeyboardEvent) => {
        if (
            !viewportEl ||
            event.defaultPrevented ||
            event.altKey ||
            event.ctrlKey ||
            event.metaKey
        ) {
            return
        }

        // Only when the viewport itself is focused — descendant inputs and
        // interactive message content keep their native key handling.
        if (event.target !== viewportEl) return

        const isHomeKey = event.key === 'Home' || event.code === 'Home'
        const isEndKey = event.key === 'End' || event.code === 'End'
        const isSpaceKey =
            event.key === ' ' ||
            event.key === 'Space' ||
            event.key === 'Spacebar' ||
            event.code === 'Space'

        const scrollByKeyboard = (delta: number, direction: 'up' | 'down') => {
            const viewport = viewportEl
            if (!viewport) return

            event.preventDefault()
            // Suppress trackScrollIntent's own keydown listener — the intent
            // is marked below with the resolved direction.
            event.stopImmediatePropagation()
            handleViewportScrollIntent({ direction })
            if (direction === 'up' && getMaxScroll(viewport) > 0) {
                // A keypress is a discrete, unambiguous command — there is
                // no "accidental" ArrowUp to absorb, unlike pointer noise.
                // Disengage immediately instead of asking the displacement
                // policy, whose threshold exists for jitter and can exceed a
                // single 40px line step (#50). The at-bottom zone will not
                // re-capture an upward arrival (see
                // decideFollowBottomAfterScroll).
                setFollowingBottom(false)
            }
            // Write the DOM only — handleScroll owns the scrollTop state
            // sync. Pre-syncing here would zero the displacement the scroll
            // event reports, and the follow policy decides on displacement.
            viewport.scrollTop += delta
        }

        if (event.key === 'ArrowUp' || event.code === 'ArrowUp') {
            scrollByKeyboard(-40, 'up')
            return
        }

        if (event.key === 'ArrowDown' || event.code === 'ArrowDown') {
            scrollByKeyboard(40, 'down')
            return
        }

        if (event.key === 'PageUp' || event.code === 'PageUp') {
            scrollByKeyboard(-viewportEl.clientHeight * 0.85, 'up')
            return
        }

        if (event.key === 'PageDown' || event.code === 'PageDown') {
            scrollByKeyboard(viewportEl.clientHeight * 0.85, 'down')
            return
        }

        if (isSpaceKey) {
            scrollByKeyboard(
                viewportEl.clientHeight * 0.85 * (event.shiftKey ? -1 : 1),
                event.shiftKey ? 'up' : 'down'
            )
            return
        }

        if (isHomeKey) {
            event.preventDefault()
            event.stopImmediatePropagation()
            handleViewportScrollIntent({ direction: 'up' })
            viewportEl.scrollTop = 0
            setFollowingBottom(false)
            scheduleScrollProgressPreservation()
            return
        }

        if (isEndKey) {
            event.preventDefault()
            event.stopImmediatePropagation()
            layoutPreservation.begin()
            handleViewportScrollIntent({ direction: 'down' })
            snapToBottom()
        }
    }

    /** Svelte action: keyboard scrolling for the focusable viewport. */
    const handleViewportKeyboard = (node: HTMLElement) => {
        node.addEventListener('keydown', handleViewportKeydown)

        return {
            destroy() {
                node.removeEventListener('keydown', handleViewportKeydown)
            }
        }
    }

    /** Returns the computed target scrollTop, so callers can detect a clamped write. */
    const restoreCurrentVisualAnchor = (anchor: VisualAnchor): number | null => {
        if (!viewportEl) return null
        const targetScrollTop = restoreVisualAnchor({
            anchor,
            messages,
            getMessageId,
            heightCache,
            estimatedHeight: estimatedMessageHeight,
            topGap: topGap + tailRemovalReserve,
            headerHeight
        })
        if (targetScrollTop === null) return null
        viewportEl.scrollTop = targetScrollTop
        scrollTop = viewportEl.scrollTop
        setFollowingBottom(isAtViewportBottom())
        return targetScrollTop
    }

    const scheduleAnchorRestore = (anchor: VisualAnchor | null) => {
        if (!anchor || !viewportEl || !canPreserveAnchor()) return
        // A rAF is in flight iff an anchor is pending; the first anchor wins.
        if (pendingAnchor) return
        pendingAnchor = anchor
        layoutPreservation.begin()
        requestAnimationFrame(() => {
            const anchorToRestore = pendingAnchor
            pendingAnchor = null
            layoutPreservation.end()
            if (anchorToRestore && canPreserveAnchor()) {
                restoreCurrentVisualAnchor(anchorToRestore)
            }
        })
    }

    /**
     * Pre-paint anchor restore for ResizeObserver contexts. A measurement
     * correction shifts everything below the measured item immediately, and
     * the height cache's prefix sums are already flushed synchronously — so
     * restoring here keeps the anchored message visually stationary in the
     * same frame the correction landed. The rAF-deferred restore alone
     * painted the full estimate miss for one frame per measured message
     * (#44). The same anchor is then re-asserted by the coalesced deferred
     * restore as a settle net: if same-frame relayout (the deferred
     * height-cache flush updating the spacer, shrink corrections clamping)
     * moves the write, the retry next frame restores the intended position.
     */
    const restoreAnchorPrePaint = (anchor: VisualAnchor | null) => {
        if (!anchor || !viewportEl || !canPreserveAnchor()) return
        layoutPreservation.begin()
        restoreCurrentVisualAnchor(anchor)
        scheduleAnchorRestore(anchor)
    }

    /**
     * Capture the reading anchor for a history prepend straight from the DOM.
     *
     * Runs in `$effect.pre`, before the prepended messages are rendered, so
     * the still-painted layout is the pre-change one. A DOM read (topmost
     * still-visible message + its viewport-relative top) is used instead of
     * `captureCurrentVisualAnchor` because the derived offsets have already
     * been invalidated by the new `messages` prop at this point — reading them
     * would sync the height cache to the *new* array and yield a prepended
     * message as the anchor (the very teleport we are preventing). The DOM,
     * by contrast, is authoritatively pre-paint here.
     */
    const capturePrependAnchorFromDom = (): VisualAnchor | null => {
        if (!viewportEl || !itemsEl) return null
        const viewportTop = viewportEl.getBoundingClientRect().top
        for (const child of itemsEl.querySelectorAll<HTMLElement>('[data-message-id]')) {
            const rect = child.getBoundingClientRect()
            // First message whose box still overlaps the viewport top — the
            // one the user is reading against.
            if (rect.bottom <= viewportTop + 1) continue
            const messageId = child.dataset.messageId
            if (!messageId) continue
            return { messageId, offsetFromViewportTop: rect.top - viewportTop }
        }
        return null
    }

    /**
     * Post-tick dispatcher for a detected history prepend, shaped like
     * `handleLayoutHeightChange`. Deferred to `tick()` because a scrollTop
     * write before the spacer grows would clamp to the old, shorter
     * scrollHeight; every cell re-checks live state — follow or preservation
     * may have changed between capture and dispatch.
     *
     * Following + preservation idle: one instant re-pin of the bottom (see
     * `lastMessagesChangeWasPrepend` for why never the smooth ease); the
     * later re-measure growth of the prepended items is held by the
     * ResizeObserver path (`snapToBottomPrePaint`), which stays on its
     * instant branch because the growth effect suppresses the smooth snap
     * for prepends.
     *
     * Following + preservation active (prepend landing in the window right
     * after the user flicks back to the bottom): the preserver's baseline
     * sits at progress≈1 with a downward direction, so its rAF pass derives
     * the new bottom as its target and re-syncs follow — the same routing
     * `handleLayoutHeightChange` uses for this cell.
     *
     * Not following: restore the captured reading anchor. Deliberately NOT
     * gated on `canPreserveAnchor()`: a prepend can arrive via
     * `onNeedHistory` *during* an active upward scroll, when
     * `isUserScrollPreservationActive()` is true. The scroll-progress
     * preserver only preserves normalized progress through growth *below*
     * the viewport, so it is a no-op for growth *above* — it cannot pin the
     * reading message across a prepend, and would otherwise drag scrollTop
     * back toward its stale ratio. We restore the anchor and then feed the
     * preserver its new baseline via the public `commitAdjustment`, so the
     * two cooperate without reaching into its internals.
     */
    const handlePrependLayoutChange = (anchor: VisualAnchor | null) => {
        pendingPrependDispatch = false
        if (!viewportEl) return

        if (isFollowingBottom) {
            if (isUserScrollPreservationActive()) {
                scheduleScrollProgressPreservation()
            } else {
                layoutPreservation.begin()
                jumpToBottom()
            }
            return
        }

        if (!anchor) return
        layoutPreservation.begin()
        restoreCurrentVisualAnchor(anchor)

        const now = performance.now()
        if (scrollProgressPreserver.isActive(now)) {
            const geometry = captureViewportGeometry()
            if (geometry) scrollProgressPreserver.commitAdjustment(geometry, now)
        }

        // Settle net for late re-measurement of the anchored/neighbour items
        // (mirrors the ResizeObserver path). Gated on canPreserveAnchor by
        // design — once idle it re-asserts; mid-scroll it defers to the
        // preserver baseline committed above.
        scheduleAnchorRestore(anchor)
    }

    const restoreScrollProgressIfNeeded = (now: number): ScrollGeometry | null => {
        if (!viewportEl) return null

        const currentGeometry = captureViewportGeometry()
        if (!currentGeometry) return null

        const targetScrollTop = scrollProgressPreserver.getPreservationTarget({
            current: currentGeometry,
            now
        })
        if (targetScrollTop === null) return null

        viewportEl.scrollTop = targetScrollTop
        scrollTop = viewportEl.scrollTop

        const adjustedGeometry = captureViewportGeometry()
        if (adjustedGeometry) {
            scrollProgressPreserver.commitAdjustment(adjustedGeometry, now)
        }

        return adjustedGeometry
    }

    /** Snap progress back if needed, then sync follow state off the adjusted geometry. */
    const restoreProgressAndSyncFollow = (now: number) => {
        const adjusted = restoreScrollProgressIfNeeded(now)
        if (adjusted) setFollowingBottom(isAtViewportBottom(adjusted))
    }

    const stopScrollMutationObserver = () => {
        scrollMutationObserver?.disconnect()
        scrollMutationObserver = null
    }

    const startScrollMutationObserver = () => {
        if (!contentEl || scrollMutationObserver) return

        scrollMutationObserver = new MutationObserver(() => {
            if (!isUserScrollPreservationActive()) {
                stopScrollMutationObserver()
                return
            }

            restoreProgressAndSyncFollow(performance.now())
            scheduleScrollProgressPreservation()
        })
        // childList + subtree only (#32): attribute observation measurably added
        // nothing — the rAF preservation loop re-corrects every frame while the
        // user-scroll window is open and wrapper ResizeObservers correct pre-paint,
        // so style-driven growth mid-scroll never produced a frame-level jump even
        // at 8 blocks x 600px (see tests/chat/scroll-window-attr-growth.spec.ts,
        // the referee from that experiment). Re-add via attributeFilter if that
        // spec ever needs attribute records to stay green.
        scrollMutationObserver.observe(contentEl, {
            childList: true,
            subtree: true
        })
    }

    const scheduleScrollProgressPreservation = () => {
        if (
            !viewportEl ||
            pendingProgressPreservation ||
            (isFollowingBottom && !isUserScrollPreservationActive())
        ) {
            return
        }
        startScrollMutationObserver()
        pendingProgressPreservation = true
        requestAnimationFrame(() => {
            pendingProgressPreservation = false
            if (!viewportEl || (isFollowingBottom && !isUserScrollPreservationActive())) return

            const now = performance.now()
            restoreProgressAndSyncFollow(now)

            if (scrollProgressPreserver.isActive(now)) {
                scheduleScrollProgressPreservation()
            } else {
                stopScrollMutationObserver()
            }
        })
    }

    /**
     * Anchor for a height change landing while the user is actively
     * scrolling UP through the backlog. The scroll-progress preserver cannot
     * help here: for upward input it only corrects progress *gain*, and
     * growth above the viewport makes progress drop — so late growth
     * (loading tables, estimate-miss corrections) would shove the reading
     * content down by its full height in one painted frame.
     *
     * Anchored to the first message wholly at/below the viewport top rather
     * than the straddling one: growth cannot be located *within* a message
     * at pitch granularity, and the straddling message's compact regions sit
     * above the fold — pinning the first fully visible top is the strongest
     * guarantee message-level anchoring can give (everything the user can
     * see below the fold stays put), matching native scroll anchoring's
     * choice of an in-view anchor node.
     */
    const captureMidScrollUpAnchor = (): VisualAnchor | null => {
        if (!viewportEl || messages.length === 0) return null
        const currentScrollTop = viewportEl.scrollTop
        let index = Math.min(Math.max(visibleRange.visibleStart, 0), messages.length - 1)
        const indexTop =
            topGap +
            tailRemovalReserve +
            headerHeight +
            calculateOffsetForIndex(
                messages,
                index,
                getMessageId,
                heightCache,
                estimatedMessageHeight
            )
        if (indexTop < currentScrollTop - 1 && index < messages.length - 1) index += 1
        return captureVisualAnchor({
            messages,
            getMessageId,
            heightCache,
            estimatedHeight: estimatedMessageHeight,
            visibleStart: index,
            topGap: topGap + tailRemovalReserve,
            headerHeight,
            scrollTop: currentScrollTop
        })
    }

    /** Anchor the first visible message before a layout change, unless pinned to bottom. */
    const captureLayoutAnchor = (): VisualAnchor | null => {
        if (isFollowingBottom) return null
        if (!isUserScrollPreservationActive()) return captureCurrentVisualAnchor()
        // Mid-scroll: only upward scrollers get anchor compensation — for
        // downward input the progress preserver already owns the position,
        // and an anchor restore would cancel its trajectory correction.
        return scrollProgressPreserver.getActiveDirection(performance.now()) === 'up'
            ? captureMidScrollUpAnchor()
            : null
    }

    /**
     * Mid-scroll growth compensation, mirroring handlePrependLayoutChange's
     * not-following cell: one instant anchor restore (pre-paint — we are in
     * ResizeObserver context), then feed the progress preserver its adjusted
     * baseline via the public commitAdjustment so it doesn't drag scrollTop
     * back toward the stale pre-growth ratio. No deferred settle net on
     * purpose: a rAF-later re-assert would fight the user's next scroll step.
     */
    const restoreAnchorMidScroll = (anchor: VisualAnchor) => {
        if (!viewportEl) return
        layoutPreservation.begin()
        const target = restoreCurrentVisualAnchor(anchor)
        if (target !== null && viewportEl.scrollTop < target - 0.5) {
            // The write clamped: the compensation needs scroll range the
            // spacer doesn't have yet, because the height cache's version
            // bump (and the effect that resizes the spacer) is deferred.
            // Near the bottom this shortfall is the whole jump — land the
            // bump and flush synchronously (we are pre-paint in
            // ResizeObserver context), then re-assert against the grown
            // range. The flush must stay on this clamped branch: flushing
            // BEFORE the write re-renders against the stale scrollTop and
            // moves content ahead of the compensation.
            heightCache.flushPendingBump()
            flushSync()
            restoreCurrentVisualAnchor(anchor)
        }
        const now = performance.now()
        if (scrollProgressPreserver.isActive(now)) {
            const geometry = captureViewportGeometry()
            if (geometry) scrollProgressPreserver.commitAdjustment(geometry, now)
        }
    }

    const handleLayoutHeightChange = (anchor: VisualAnchor | null) => {
        if (isUserScrollPreservationActive()) {
            restoreProgressAndSyncFollow(performance.now())
        }

        if (isFollowingBottom) {
            if (isUserScrollPreservationActive()) {
                scheduleScrollProgressPreservation()
            } else {
                snapToBottomPrePaint()
            }
            return
        }

        if (isUserScrollPreservationActive()) {
            // An anchor here means the capture saw an active upward scroll —
            // see captureLayoutAnchor for why downward input stays with the
            // progress preserver.
            if (anchor) restoreAnchorMidScroll(anchor)
            scheduleScrollProgressPreservation()
            return
        }

        restoreAnchorPrePaint(anchor)
        scheduleScrollProgressPreservation()
    }

    /**
     * Shared protocol for ResizeObserver measurement callbacks: the anchor
     * MUST be captured against pre-change offsets — the sync restore paints
     * from it in the same frame — so the capture-mutate-handle ordering
     * lives here, in one place.
     */
    const applyMeasuredHeightChange = (apply: () => void) => {
        const anchor = captureLayoutAnchor()
        apply()
        handleLayoutHeightChange(anchor)
    }

    // ── Scroll event handler ────────────────────────────────────────
    const handleScroll = () => {
        if (!viewportEl) return

        // Scroll events fired by our own smooth-scroll animation must not be
        // read as the user leaving the bottom. A real user interaction raises
        // scroll intent, which cancels the animation and falls through to the
        // normal follow-bottom decision below. Bail before the full geometry
        // capture — the ease writes scrollTop every frame and keeps the
        // scroll signal in sync itself.
        if (isAnimatingToBottom && !scrollIntent.isActive) {
            scrollTop = viewportEl.scrollTop
            return
        }

        const previousScrollTop = scrollTop
        const currentGeometry = captureViewportGeometry()
        if (!currentGeometry) return
        scrollTop = currentGeometry.scrollTop

        if (isAnimatingToBottom) {
            finishSmoothScroll()
        }

        const now = performance.now()
        if (scrollIntent.isActive) {
            scrollProgressPreserver.recordUserScroll({
                previousScrollTop,
                current: currentGeometry,
                now
            })
        }

        const adjustedGeometry = restoreScrollProgressIfNeeded(now)

        const settledGeometry = adjustedGeometry ?? currentGeometry
        const attribution = {
            userScrolling: scrollIntent.isActive,
            preservingLayout: layoutPreservation.isActive,
            landedOnClampBoundary:
                settledGeometry.scrollTop <= 0 ||
                settledGeometry.scrollTop >= getMaxScroll(settledGeometry) - 1
        }
        const atBottom = isAtViewportBottom(settledGeometry)
        if (scrollIntent.isActive && scrollTop < previousScrollTop) {
            lastUpwardUserScrollAt = now
        }
        upwardTravelPx = accumulateUpwardTravel({
            ...attribution,
            previousScrollTop,
            scrollTop,
            atBottom,
            upwardTravelPx
        })

        const decision = decideFollowBottomAfterScroll({
            ...attribution,
            atBottom,
            wasFollowingBottom: isFollowingBottom,
            movedUp: scrollTop < previousScrollTop,
            followBottomThresholdPx,
            upwardTravelPx
        })

        if (decision.shouldEndLayoutPreservation) {
            layoutPreservation.end()
        }
        setFollowingBottom(decision.nextFollowingBottom)
        if (decision.shouldScheduleSnapToBottom) {
            scheduleSnapToBottom()
        }
        scheduleScrollProgressPreservation()

        if (onNeedHistory && scrollTop - topGap < viewportHeight * 0.5) {
            // History loading is consumer-owned async work; scroll handling must keep moving.
            void onNeedHistory()
        }
    }

    // ── Snap scheduling ─────────────────────────────────────────────
    /** Batches snap-to-bottom into a single rAF, respecting real user scroll intent. */
    const scheduleSnapToBottom = (options?: { smooth?: boolean }) => {
        if (!isFollowingBottom || !viewportEl || isUserScrollPreservationActive()) return
        // If any caller this frame wants smooth, the coalesced snap is smooth.
        if (options?.smooth) pendingSmoothSnap = true
        if (pendingSnapToBottom) return
        pendingSnapToBottom = true
        requestAnimationFrame(() => {
            pendingSnapToBottom = false
            const smooth = pendingSmoothSnap
            pendingSmoothSnap = false
            layoutPreservation.end()
            if (isFollowingBottom && !isUserScrollPreservationActive()) {
                snapToBottom({ smooth })
            }
        })
    }

    const clearTailRemovalReserve = (options?: { snap?: boolean }) => {
        if (tailRemovalReserveClearTimer !== null) {
            clearTimeout(tailRemovalReserveClearTimer)
            tailRemovalReserveClearTimer = null
        }
        tailSwapCarry.clear()
        tailRemovalReserve = 0
        if (options?.snap && isFollowingBottom && viewportEl && !isUserScrollPreservationActive()) {
            layoutPreservation.begin()
            scheduleSnapToBottom()
        }
    }

    const scheduleTailRemovalReserveClear = () => {
        if (tailRemovalReserveClearTimer !== null) {
            clearTimeout(tailRemovalReserveClearTimer)
        }
        tailRemovalReserveClearTimer = setTimeout(() => {
            clearTailRemovalReserve({ snap: true })
        }, TAIL_SWAP_RESERVE_MS)
    }

    $effect.pre(() => {
        void messageShape

        const currentIds = messages.map(getMessageId)
        const tailSwap = tailSwapCarry.observe({
            currentIds,
            getHeight: (id) => heightCache.get(id),
            estimatedHeight: estimatedMessageHeight,
            canCarryTailRemoval: isFollowingBottom && !isUserScrollPreservationActive()
        })

        if (tailSwap.carriedHeights.length > 0) {
            for (const { id, height } of tailSwap.carriedHeights) heightCache.set(id, height)
        }

        if (tailSwap.shouldClearReserve) {
            clearTailRemovalReserve({ snap: tailSwap.shouldSnapAfterClear })
        }

        if (tailSwap.reserveHeight > 0) {
            tailRemovalReserve = tailSwap.reserveHeight
            scheduleTailRemovalReserveClear()
        }

        // ── History-prepend position preservation ───────────────────
        // Detect an older-history prepend: the old first/last ids reappear
        // shifted by `newN - oldN` (mirrors ChatHeightCache.sync's prepend
        // fast path, without coupling to its private ordering). We are
        // pre-DOM-update here, so the reading anchor is captured against the
        // old layout; the correction is dispatched after `tick()`, once the
        // taller content exists (see `handlePrependLayoutChange`).
        const prev = prevMessagesShape
        const newN = currentIds.length
        const isPrepend =
            prev !== null &&
            newN > prev.count &&
            currentIds[newN - prev.count] === prev.firstId &&
            currentIds[newN - 1] === prev.lastId
        prevMessagesShape =
            newN > 0 ? { firstId: currentIds[0], lastId: currentIds[newN - 1], count: newN } : null
        lastMessagesChangeWasPrepend = isPrepend

        if (isPrepend && viewportEl && !pendingPrependDispatch) {
            const anchor = isFollowingBottom ? null : capturePrependAnchorFromDom()
            pendingPrependDispatch = true
            layoutPreservation.begin()
            void tick().then(() => handlePrependLayoutChange(anchor))
        }
    })

    // ── Measurement ─────────────────────────────────────────────────
    /**
     * Re-derive rendered message heights from layout via
     * `collectPitchChanges` (offset-delta pitches — see its doc for why the
     * entry border box is never used). Runs in ResizeObserver context, after
     * layout, so a synchronous walk is cheap, and the anchor/snap machinery
     * only engages when a pitch actually changed.
     */
    const remeasureRenderedPitches = () => {
        if (!itemsEl) return
        const changes = collectPitchChanges(itemsEl, heightCache)
        if (changes.length === 0) return
        applyMeasuredHeightChange(() => {
            for (const { id, pitch } of changes) heightCache.set(id, pitch)
        })
    }

    // One shared observer for all message wrappers: a burst of simultaneous
    // resizes arrives as a single delivery → one callback → one walk,
    // instead of one callback (and one redundant walk) per per-message
    // observer instance. Created lazily — the action only runs in the
    // browser, where ResizeObserver exists.
    let messageResizeObserver: ResizeObserver | null = null

    /** Svelte action: observe a message wrapper as a remeasure trigger. */
    const measureMessage = (node: HTMLElement) => {
        messageResizeObserver ??= new ResizeObserver((entries) => {
            // Ignore all-zero-height deliveries (e.g. display:none subtrees).
            const anyVisible = entries.some(
                (entry) => (entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height) > 0
            )
            if (anyVisible) remeasureRenderedPitches()
        })
        messageResizeObserver.observe(node)

        return {
            destroy() {
                messageResizeObserver?.unobserve(node)
            }
        }
    }

    // ── Element measurement action (header/footer) ───────────────────
    /**
     * Svelte action: attaches a ResizeObserver to track an element's height.
     * Border-box is exact here, unlike for message wrappers: header/footer
     * wrappers are flex items, which establish independent formatting
     * contexts — child margins cannot collapse through them.
     */
    const measureElement = (node: HTMLElement, setter: (_h: number) => void) => {
        let prev = 0
        const observer = new ResizeObserver((entries) => {
            for (const entry of entries) {
                const height = entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height
                if (height !== prev) {
                    applyMeasuredHeightChange(() => {
                        prev = height
                        setter(height)
                    })
                }
            }
        })
        observer.observe(node)
        return {
            destroy() {
                observer.disconnect()
                setter(0)
            }
        }
    }

    // ── Snap / smooth scroll to bottom ──────────────────────────────
    // When following the bottom and the content grows by a noticeable amount,
    // ease toward the new bottom over a few frames instead of jumping. Small
    // growth (streaming tokens, minor reflow) still lands instantly so the
    // viewport stays pinned without lag, and reduced-motion users always jump.
    const SMOOTH_FACTOR = 0.25 // fraction of the remaining distance eased per frame
    const SMOOTH_SNAP_EPSILON_PX = 6 // within this of the bottom → land exactly
    const SMOOTH_MIN_DISTANCE_PX = 80 // ignore tiny growth (streaming tokens) — jump
    const SMOOTH_MAX_DISTANCE_FLOOR_PX = 1200 // never ease a teleport-sized jump
    const SHRINK_GROW_SMOOTH_SUPPRESSION_MS = 250

    // A MediaQueryList is live — create it once and read `.matches` instead
    // of re-parsing the query on every smooth-flagged snap.
    const reducedMotionQuery =
        typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null
    const prefersReducedMotion = () => reducedMotionQuery?.matches ?? false

    /** Stop any in-flight smooth scroll. */
    const finishSmoothScroll = () => {
        isAnimatingToBottom = false
        if (scrollAnimationFrame !== null) {
            cancelAnimationFrame(scrollAnimationFrame)
            scrollAnimationFrame = null
        }
    }

    /** Instantly place the viewport at the bottom and sync the scroll signal. */
    const jumpToBottom = () => {
        if (!viewportEl) return
        const maxScroll = getMaxScroll(viewportEl)
        // Skip the no-op write when already pinned (within sub-pixel): a
        // redundant write still fires a scroll event and a handleScroll run.
        if (maxScroll > 0 && maxScroll - viewportEl.scrollTop > 0.5) {
            viewportEl.scrollTop = maxScroll
        }
        scrollTop = viewportEl.scrollTop
        // A deliberate arrival at the bottom wipes the travel slate directly.
        // The scroll event this write fires would do the same, but content
        // growth can race the async dispatch and deny the at-bottom reset —
        // leaving stale travel to spuriously unfollow on the next event.
        upwardTravelPx = 0
    }

    /**
     * One eased step toward the (live) bottom. Re-reads geometry every frame so
     * it keeps tracking content that is still growing (e.g. streaming).
     */
    const smoothScrollStep = () => {
        if (!viewportEl || !isAnimatingToBottom) return
        // Lost follow or the user took over — abandon the animation.
        if (!isFollowingBottom || isUserScrollPreservationActive()) {
            finishSmoothScroll()
            return
        }

        const maxScroll = getMaxScroll(viewportEl)
        const remaining = maxScroll - viewportEl.scrollTop
        if (remaining <= SMOOTH_SNAP_EPSILON_PX) {
            viewportEl.scrollTop = maxScroll
            scrollTop = viewportEl.scrollTop
            // Landed at the bottom — same direct travel reset as jumpToBottom.
            upwardTravelPx = 0
            finishSmoothScroll()
            return
        }

        viewportEl.scrollTop = viewportEl.scrollTop + remaining * SMOOTH_FACTOR
        scrollTop = viewportEl.scrollTop
        scrollAnimationFrame = requestAnimationFrame(smoothScrollStep)
    }

    /**
     * Bring the viewport to the bottom and sync follow state. Eases for large
     * jumps; lands instantly for small ones or when reduced motion is set.
     */
    const snapToBottom = (options?: { smooth?: boolean }) => {
        if (!viewportEl) return
        setFollowingBottom(true)

        // Already easing — the live-target loop will pick up the new bottom.
        if (isAnimatingToBottom) return

        // Ease only when a caller explicitly asks (new messages arriving while
        // pinned), once we are already anchored at the bottom, and only for
        // moderate distances. The first positioning (mount), reduced motion,
        // height/measurement settling, tiny growth, and teleport-sized jumps
        // (e.g. bulk-loading a huge backlog) all land instantly. The instant
        // path is the per-measurement hot path — keep it free of the extra
        // geometry reads the ease decision needs.
        if (options?.smooth !== true || !hasAnchoredToBottom || prefersReducedMotion()) {
            hasAnchoredToBottom = true
            jumpToBottom()
            return
        }

        const remaining = getMaxScroll(viewportEl) - viewportEl.scrollTop
        const maxEaseDistance = Math.max(SMOOTH_MAX_DISTANCE_FLOOR_PX, viewportEl.clientHeight * 3)
        if (remaining < SMOOTH_MIN_DISTANCE_PX || remaining > maxEaseDistance) {
            jumpToBottom()
            return
        }

        isAnimatingToBottom = true
        scrollAnimationFrame = requestAnimationFrame(smoothScrollStep)
    }

    /**
     * ResizeObserver correction for height changes and viewport resizes.
     * CSS scroll anchoring handles frames where content mutates too late for
     * JS to write before paint; this path still catches the common RO-timed
     * updates and keeps the cached geometry settled.
     */
    const snapToBottomPrePaint = () => {
        // The scroll events these writes fire are layout-caused, not user
        // movement — open the attribution window before writing.
        layoutPreservation.begin()
        if (!(isAnimatingToBottom || pendingSmoothSnap)) {
            snapToBottom()
        }
        scheduleSnapToBottom()
    }

    // ── Follow-bottom on new messages ───────────────────────────────
    $effect(() => {
        const count = messages.length
        // Ease only on a real message-count increase — not on the effect's
        // mount/settle re-fires, which would animate the initial positioning.
        const grew = previousMessageCount >= 0 && count > previousMessageCount
        const shrank = previousMessageCount >= 0 && count < previousMessageCount
        const now = performance.now()
        if (shrank) lastMessageCountDecreaseAt = now
        // Prepends never ride the smooth ease — see lastMessagesChangeWasPrepend.
        const shouldSmooth =
            grew &&
            !lastMessagesChangeWasPrepend &&
            now - lastMessageCountDecreaseAt > SHRINK_GROW_SMOOTH_SUPPRESSION_MS
        previousMessageCount = count
        if (isFollowingBottom && viewportEl && !isUserScrollPreservationActive()) {
            layoutPreservation.begin()
            scheduleSnapToBottom({ smooth: shouldSmooth })
        }
    })

    // ── Follow-bottom on estimate-driven height changes ─────────────
    // Measured height changes are handled synchronously in the ResizeObserver
    // path (handleLayoutHeightChange). This effect covers the one case with
    // no measurement event: totalHeight moving because unmeasured estimates
    // changed (e.g. `estimatedMessageHeight` updated, or a same-length
    // message replacement swapping estimated slots).
    $effect(() => {
        void totalHeight
        scheduleSnapToBottom()
    })

    // ── Cleanup scroll timers on destroy ────────────────────────────
    $effect(() => {
        return () => {
            finishSmoothScroll()
            clearTailRemovalReserve()
            scrollIntent.destroy()
            // destroy() ends an active intent, which may schedule a deferred snap.
            cancelDeferredFollowSnap()
            layoutPreservation.destroy()
            stopScrollMutationObserver()
            messageResizeObserver?.disconnect()
            messageResizeObserver = null
        }
    })

    // ── Viewport resize tracking ────────────────────────────────────
    $effect(() => {
        void viewportClass
        if (!viewportEl) return
        viewportHeight = viewportEl.clientHeight
        syncAnchorSentinelHeight()

        const observer = new ResizeObserver(() => {
            if (viewportEl) {
                viewportHeight = viewportEl.clientHeight
                syncAnchorSentinelHeight()
                if (isFollowingBottom) {
                    snapToBottomPrePaint()
                }
            }
        })
        observer.observe(viewportEl)
        return () => observer.disconnect()
    })

    // ── Debug info ──────────────────────────────────────────────────
    const buildDebugInfo = (): SvelteVirtualChatDebugInfo => {
        const measuredCount = heightCache.size
        return {
            totalMessages: messages.length,
            renderedCount: renderedMessages.length,
            measuredCount,
            startIndex: visibleRange.start,
            endIndex: visibleRange.end,
            totalHeight: layoutTotalHeight,
            scrollTop,
            viewportHeight,
            isFollowingBottom,
            averageHeight:
                measuredCount > 0
                    ? Math.round(layoutTotalHeight / messages.length)
                    : estimatedMessageHeight,
            heightCacheVersion: heightCache.version
        }
    }

    // Debug-info effect — narrowed to fire only on user-meaningful changes:
    // visible-range crossings, follow-bottom flips, and per-message height
    // mutations (via `heightCache.version`). The 60 Hz scrollTop signal is
    // intentionally excluded — consumers wanting per-pixel scroll updates
    // can poll `getDebugInfo()` directly or wire a separate handler in a
    // future API.
    //
    // `untrack()` keeps `buildDebugInfo()`'s internal reads (scrollTop,
    // totalHeight, etc.) from creating implicit dependencies — without it,
    // narrowing the explicit deps wouldn't matter because the snapshot call
    // would still pick them up.
    // `messages.length` is in the key so consumers using in-place mutation
    // (e.g. `messages.push(...)`) still get an `onDebugInfo` fire — the
    // slice cache from the rendered-messages memoization can otherwise
    // return the same slice across an append, leaving `renderedMessages.length`
    // and `visibleRange` unchanged.
    const debugShape = $derived(
        `${messageShape}|${messages.length}|${renderedMessages.length}|${visibleRange.start}|${visibleRange.end}|${isFollowingBottom}|${heightCache.version}`
    )
    $effect(() => {
        void debugShape
        const info = untrack(() => buildDebugInfo())
        onDebugInfo?.(info)
    })

    // ── Public API ──────────────────────────────────────────────────

    /**
     * Scroll the viewport to the bottom.
     *
     * @param options - Optional configuration
     * @param options.smooth - Use smooth scrolling animation (default: false)
     *
     * @example
     * ```ts
     * chat.scrollToBottom()
     * chat.scrollToBottom({ smooth: true })
     * ```
     */
    export const scrollToBottom = (options?: { smooth?: boolean }) => {
        if (!viewportEl) return
        setFollowingBottom(true)
        viewportEl.scrollTo({
            top: viewportEl.scrollHeight,
            behavior: options?.smooth ? 'smooth' : 'instant'
        })
    }

    /**
     * Scroll to a specific message by its ID.
     *
     * If the message ID is not found in the messages array, this is a no-op.
     *
     * @param id - The message ID as returned by `getMessageId`
     * @param options - Optional configuration
     * @param options.smooth - Use smooth scrolling animation (default: false)
     *
     * @example
     * ```ts
     * chat.scrollToMessage('msg-42')
     * chat.scrollToMessage('msg-42', { smooth: true })
     * ```
     */
    export const scrollToMessage = (id: string, options?: { smooth?: boolean }) => {
        const index = messages.findIndex((m) => getMessageId(m) === id)
        if (index === -1) return

        const offset =
            topGap +
            headerHeight +
            tailRemovalReserve +
            calculateOffsetForIndex(
                messages,
                index,
                getMessageId,
                heightCache,
                estimatedMessageHeight
            )

        scrollProgressPreserver.reset()
        setFollowingBottom(false)
        viewportEl?.scrollTo({
            top: offset,
            behavior: options?.smooth ? 'smooth' : 'instant'
        })
    }

    /**
     * Check if the viewport is currently following bottom.
     *
     * Returns `true` when the viewport is within `followBottomThresholdPx`
     * of the bottom, meaning new messages will auto-scroll into view.
     *
     * @returns Whether the viewport is pinned to the bottom
     *
     * @example
     * ```ts
     * if (chat.isAtBottom()) {
     *     // User sees the latest message
     * }
     * ```
     */
    export const isAtBottom = (): boolean => {
        return isFollowingBottom
    }

    /**
     * Get a snapshot of the current internal state.
     *
     * Returns debug information including total messages, rendered DOM count,
     * measured heights, visible range, scroll position, and follow state.
     *
     * @returns Current debug info snapshot
     *
     * @example
     * ```ts
     * const info = chat.getDebugInfo()
     * console.log(`${info.renderedCount}/${info.totalMessages} in DOM`)
     * ```
     */
    export const getDebugInfo = (): SvelteVirtualChatDebugInfo => {
        return buildDebugInfo()
    }
</script>

<div
    class={containerClass}
    data-testid={testId ? `${testId}-container` : undefined}
    style="display: flex; flex-direction: column; overflow: hidden;"
>
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <div
        bind:this={viewportEl}
        class={viewportClass}
        onscroll={handleScroll}
        use:handleViewportKeyboard
        use:trackViewportScrollIntent
        style="overflow-y: auto; overflow-anchor: auto; flex: 1 1 0%; min-height: 0;"
        data-testid={testId ? `${testId}-viewport` : undefined}
        role="region"
        aria-label={viewportLabel}
        tabindex="0"
    >
        <div
            bind:this={contentEl}
            style="min-height: 100%; position: relative; width: 100%; display: flex; flex-direction: column; justify-content: flex-end;"
            data-testid={testId ? `${testId}-content` : undefined}
        >
            {#if header}
                <div
                    use:measureElement={(h) => (headerHeight = h)}
                    style="flex-shrink: 0; overflow-anchor: none;"
                    data-testid={testId ? `${testId}-header` : undefined}
                >
                    {@render header()}
                </div>
            {/if}
            <div style="height: {layoutTotalHeight}px; position: relative; flex-shrink: 0;">
                <div
                    bind:this={itemsEl}
                    style="position: absolute; top: 0; left: 0; right: 0; transform: translateY({startOffset}px);"
                >
                    {#if tailRemovalReserve > 0}
                        <div
                            style="height: {tailRemovalReserve}px; overflow-anchor: none; margin: 0; padding: 0; pointer-events: none;"
                            aria-hidden="true"
                        ></div>
                    {/if}
                    {#each renderedMessages as message, i (getMessageId(message))}
                        {@const globalIndex = visibleRange.start + i}
                        <div
                            use:measureMessage
                            style="overflow-anchor: none;"
                            data-testid={testId ? `${testId}-item-${globalIndex}` : undefined}
                            data-message-id={getMessageId(message)}
                        >
                            {@render renderMessage(message, globalIndex)}
                        </div>
                    {/each}
                    {#if messages.length > 0 && visibleRange.end === messages.length - 1}
                        <!-- Pitch measurement ignores non-message children, so the anchor can stay last in DOM order. -->
                        <div
                            style="position: absolute; left: 0; right: 0; bottom: 0; height: {anchorSentinelHeight}px; overflow-anchor: auto; margin: 0; padding: 0; pointer-events: none;"
                            data-testid={testId ? `${testId}-anchor` : undefined}
                            aria-hidden="true"
                        ></div>
                    {/if}
                </div>
            </div>
            {#if footer}
                <div
                    use:measureElement={(h) => (footerHeight = h)}
                    style="flex-shrink: 0; overflow-anchor: none;"
                    data-testid={testId ? `${testId}-footer` : undefined}
                >
                    {@render footer()}
                </div>
            {/if}
        </div>
    </div>
</div>
