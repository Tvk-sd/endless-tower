"use client"

import { useState, useCallback, useRef, useEffect, useLayoutEffect } from "react"
import { Stone, EXPANDED_W } from "./stone"
import { AddStoneButton } from "./add-stone-button"
import { StoneDetail } from "./stone-detail"
import { ArchiveScreen } from "./archive-screen"
import { TowerDetailScreen } from "./tower-detail-screen"
import type { Task, CompletedSession } from "@/lib/store"
import { generateId, saveState, saveTower } from "@/lib/store"
import { SaveTowerDialog } from "./save-tower-dialog"
import { hashString } from "@/lib/stone-paths"
import { animate, rippleImpact, nudgeAbove, EASE_SETTLE, EASE_LIFT } from "@/lib/motion"
import {
  TOWER_PAD_TOP,
  STONE_STEP,
  getTowerHeight,
} from "@/lib/tower-layout"
import { useTowerScale } from "@/hooks/use-tower-scale"

interface MainScreenProps {
  initialTasks: Task[]
  initialSessions: CompletedSession[]
  hasOnboarded: boolean
}

const ENABLE_SWING = false

const HOLD_DELAY_MS = 300 // press this long before the fill starts
const HOLD_FILL_MS = 1200 // then hold this long to complete
const DRAG_SLOP_PX = 8 // movement that turns a press into a drag

// One pointer interaction with a stone, from press to release
interface Gesture {
  id: string
  index: number
  pointerId: number
  isMouse: boolean
  canDrag: boolean
  startX: number
  startY: number
  phase: "pending" | "hold" | "drag" | "cancelled"
  // drag only
  el: HTMLElement | null
  originY: number
  startScroll: number
  lastY: number
  over: number
}

// Single-level undo for destructive actions (delete / complete)
type UndoAction =
  | { kind: "delete"; task: Task; index: number }
  | { kind: "complete"; id: string }

export function MainScreen({ initialTasks, initialSessions, hasOnboarded }: MainScreenProps) {
  const [tasks, setTasks] = useState<Task[]>(initialTasks)
  const [sessions, setSessions] = useState<CompletedSession[]>(initialSessions)
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [completingId, setCompletingId] = useState<string | null>(null)
  const [justCompletedId, setJustCompletedId] = useState<string | null>(null)
  const [showArchive, setShowArchive] = useState(false)
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null)
  const [showSaveDialog, setShowSaveDialog] = useState(false)
  const [dragIndex, setDragIndex] = useState<number | null>(null)
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null)
  const [flipTick, setFlipTick] = useState(0)
  const [newStoneId, setNewStoneId] = useState<string | null>(null)
  const [fallingId, setFallingId] = useState<string | null>(null)
  const [fallFromPx, setFallFromPx] = useState(360)
  const [fallPadPx, setFallPadPx] = useState(0)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [undoAction, setUndoAction] = useState<UndoAction | null>(null)
  const [undoVisible, setUndoVisible] = useState(false)
  const undoTimersRef = useRef<ReturnType<typeof setTimeout>[]>([])

  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const gestureRef = useRef<Gesture | null>(null)
  const autoScrollRef = useRef<number | null>(null)
  const flipFromRef = useRef<Map<string, number> | null>(null)
  const flipAnimsRef = useRef<Animation[]>([])
  const enterIdRef = useRef<string | null>(null)
  const removingRef = useRef<string | null>(null)
  const celebrateTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const tasksRef = useRef<Task[]>(initialTasks)
  tasksRef.current = tasks
  const holdDetectRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pointerDownTimeRef = useRef<number>(0)
  const lastEditEndRef = useRef<number>(0)
  const holdActiveRef = useRef<boolean>(false)
  const stackRef = useRef<HTMLDivElement>(null)
  const prevTaskCountRef = useRef<number>(initialTasks.length)
  const towerRef = useRef<HTMLDivElement>(null)
  const scale = useTowerScale()
  const scaleRef = useRef(scale)
  scaleRef.current = scale

  const innerEl = useCallback(
    (id: string) =>
      towerRef.current?.querySelector<HTMLElement>(`[data-stone-inner="${id}"]`) ?? null,
    []
  )

  // FLIP, step 1: remember where every stone is on screen right now. Call
  // just before a change that moves stones (delete, undo, reorder); the
  // layout effect below then glides each stone from here to its new slot.
  const snapshotPositions = useCallback(() => {
    const from = new Map<string, number>()
    towerRef.current
      ?.querySelectorAll<HTMLElement>("[data-stone]")
      .forEach((el) => from.set(el.dataset.stone!, el.getBoundingClientRect().top))
    flipFromRef.current = from
    setFlipTick((t) => t + 1)
  }, [])

  // FLIP, step 2: after the DOM has updated, animate from old to new position
  useLayoutEffect(() => {
    const from = flipFromRef.current
    flipFromRef.current = null
    if (!from || !towerRef.current) return
    flipAnimsRef.current.forEach((a) => a.cancel())
    flipAnimsRef.current = []
    towerRef.current.querySelectorAll<HTMLElement>("[data-stone]").forEach((el) => {
      el.style.removeProperty("--drag-y")
      const prevTop = from.get(el.dataset.stone!)
      if (prevTop === undefined) return
      const dy = prevTop - el.getBoundingClientRect().top
      if (Math.abs(dy) < 1) return
      const anim = animate(
        el,
        [{ transform: `translateY(${dy}px)` }, { transform: "translateY(0)" }],
        { duration: 440, easing: EASE_SETTLE }
      )
      if (anim) flipAnimsRef.current.push(anim)
    })
    // A stone restored by undo is set back down into its slot
    if (enterIdRef.current) {
      animate(
        innerEl(enterIdRef.current),
        [
          { transform: "translateY(-36px) scale(0.96)", opacity: 0 },
          { transform: "translateY(0) scale(1)", opacity: 1 },
        ],
        { duration: 480, easing: EASE_SETTLE }
      )
      enterIdRef.current = null
    }
  }, [flipTick, innerEl])

  // Once a hold or drag owns the touch, stop the browser from scrolling
  useEffect(() => {
    const el = stackRef.current
    if (!el) return
    const onTouchMove = (e: TouchEvent) => {
      const phase = gestureRef.current?.phase
      if ((phase === "hold" || phase === "drag") && e.cancelable) e.preventDefault()
    }
    el.addEventListener("touchmove", onTouchMove, { passive: false })
    return () => el.removeEventListener("touchmove", onTouchMove)
  }, [])

  useEffect(() => {
    return () => {
      if (autoScrollRef.current !== null) cancelAnimationFrame(autoScrollRef.current)
      if (celebrateTimerRef.current) clearTimeout(celebrateTimerRef.current)
    }
  }, [])

  useEffect(() => {
    saveState({ tasks, sessions, hasOnboarded })
  }, [tasks, sessions, hasOnboarded])

  // Forward native wheel events to the scroll container
  useEffect(() => {
    const el = stackRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      el.scrollTop += e.deltaY
    }
    el.addEventListener("wheel", onWheel, { passive: false })
    return () => el.removeEventListener("wheel", onWheel)
  }, [])

  // Swing animation — pendulum sway, amplitude + period scale with stone count
  useEffect(() => {
    const el = towerRef.current
    if (!el || !ENABLE_SWING || tasks.length === 0) {
      if (el) el.style.transform = ""
      return
    }
    const amplitude = Math.min(tasks.length * 0.35, 3.5)
    const period = (3.5 + tasks.length * 0.3) * 1000
    let rafId: number
    const animate = (ts: number) => {
      el.style.transform = `rotate(${amplitude * Math.sin((ts / period) * 2 * Math.PI)}deg)`
      rafId = requestAnimationFrame(animate)
    }
    rafId = requestAnimationFrame(animate)
    return () => cancelAnimationFrame(rafId)
  }, [tasks.length])

  // Scroll to the top when a new stone is added — it lands on top of the tower
  useEffect(() => {
    if (tasks.length > prevTaskCountRef.current && stackRef.current) {
      stackRef.current.scrollTop = 0
    }
    prevTaskCountRef.current = tasks.length
  }, [tasks.length])

  // Measure fall distance before first paint: from above the stack down to landing slot
  useLayoutEffect(() => {
    if (!newStoneId || !towerRef.current || !stackRef.current) return
    const stack = stackRef.current
    const tower = towerRef.current
    stack.scrollTop = 0
    const landingInView = tower.offsetTop + TOWER_PAD_TOP * scale - stack.scrollTop
    const fall = Math.max(landingInView + 16, Math.round(stack.clientHeight * 0.55))
    setFallFromPx(fall)
    // Headroom above the tower so the stone isn't clipped while falling
    setFallPadPx(Math.max(0, fall - landingInView))
    // Start the drop animation only after distance is measured
    setFallingId(newStoneId)
  }, [newStoneId, tasks.length, scale])

  const addTask = useCallback((text: string) => {
    const newTask: Task = {
      id: generateId(),
      text,
      createdAt: Date.now(),
    }
    // Stones already in the tower get pressed down when the new one lands
    const below = tasksRef.current
      .map((t) => innerEl(t.id))
      .filter((el): el is HTMLElement => !!el)
    // Prepend: the new stone lands on top of the tower
    setTasks((prev) => [newTask, ...prev])
    setNewStoneId(newTask.id)
    const fallMs = 640 + (hashString(newTask.id) % 160)
    rippleImpact(below, fallMs * 0.72)
    setTimeout(() => {
      setNewStoneId(null)
      setFallingId(null)
      setFallPadPx(0)
    }, fallMs + 120)
  }, [innerEl])

  // Offer a quiet single-level undo for ~5s; a new destructive action
  // replaces the previous window (spec item 3)
  const armUndo = useCallback((action: UndoAction) => {
    undoTimersRef.current.forEach(clearTimeout)
    setUndoAction(action)
    setUndoVisible(false)
    undoTimersRef.current = [
      setTimeout(() => setUndoVisible(true), 20),
      setTimeout(() => setUndoVisible(false), 4600),
      setTimeout(() => setUndoAction(null), 5000),
    ]
  }, [])

  const clearUndo = useCallback(() => {
    undoTimersRef.current.forEach(clearTimeout)
    undoTimersRef.current = []
    setUndoAction(null)
    setUndoVisible(false)
  }, [])

  useEffect(() => {
    return () => undoTimersRef.current.forEach(clearTimeout)
  }, [])

  const performUndo = useCallback(() => {
    if (!undoAction) return
    if (undoAction.kind === "delete") {
      // The stone is set back in; the others make room
      snapshotPositions()
      enterIdRef.current = undoAction.task.id
      setTasks((prev) => {
        const next = [...prev]
        next.splice(Math.min(undoAction.index, next.length), 0, undoAction.task)
        return next
      })
    } else {
      setTasks((prev) =>
        prev.map((t) =>
          t.id === undoAction.id ? { ...t, completedAt: undefined } : t
        )
      )
    }
    clearUndo()
  }, [undoAction, clearUndo, snapshotPositions])

  const removeTask = useCallback((id: string) => {
    const index = tasks.findIndex((t) => t.id === id)
    if (index === -1) return
    if (removingRef.current) return
    removingRef.current = id
    const task = tasks[index]
    const commit = () => {
      removingRef.current = null
      // The tower closes the gap once the stone is gone
      snapshotPositions()
      setTasks((prev) => prev.filter((t) => t.id !== id))
      setExpandedId(null)
      armUndo({ kind: "delete", task, index })
    }
    // The stone is lifted off the tower before it disappears
    const lift = animate(
      innerEl(id),
      [
        { transform: "translateY(0) scale(1)", opacity: 1 },
        { transform: "translateY(-36px) scale(0.96)", opacity: 0 },
      ],
      { duration: 360, easing: EASE_LIFT, fill: "forwards" }
    )
    if (lift) {
      lift.onfinish = commit
      lift.oncancel = commit
    } else {
      commit()
    }
  }, [tasks, armUndo, innerEl, snapshotPositions])

  const updateTaskText = useCallback((id: string, text: string) => {
    setTasks((prev) =>
      prev.map((t) => (t.id === id ? { ...t, text } : t))
    )
  }, [])

  // Mark a task as completed -- it stays in the stack with colored fill.
  // Completions live in the current tower only; the archive is written
  // exclusively through the Save dialog (handleSave).
  const completeTask = useCallback((id: string) => {
    const completedAt = Date.now()
    setTasks((prev) =>
      prev.map((t) => (t.id === id ? { ...t, completedAt } : t))
    )
    setCompletingId(null)
    holdActiveRef.current = false
    if (gestureRef.current?.id === id) gestureRef.current.phase = "cancelled"
    armUndo({ kind: "complete", id })

    // Payoff: the outline ripples outward, the stone settles, and the
    // stones resting on it shift a little
    setJustCompletedId(id)
    if (celebrateTimerRef.current) clearTimeout(celebrateTimerRef.current)
    celebrateTimerRef.current = setTimeout(() => setJustCompletedId(null), 1000)
    animate(
      innerEl(id),
      [
        { transform: "scale(1)" },
        { transform: "scale(1.035)", offset: 0.4 },
        { transform: "scale(1)" },
      ],
      { duration: 720, easing: EASE_SETTLE }
    )
    const index = tasksRef.current.findIndex((t) => t.id === id)
    nudgeAbove(
      tasksRef.current
        .slice(0, Math.max(index, 0))
        .reverse()
        .map((t) => innerEl(t.id))
        .filter((el): el is HTMLElement => !!el)
    )
  }, [armUndo, innerEl])

  const addTaskToSession = useCallback((sessionId: string, text: string) => {
    const newTask: Task = {
      id: generateId(),
      text,
      createdAt: Date.now(),
    }
    setSessions((prev) =>
      prev.map((s) =>
        s.id === sessionId ? { ...s, tasks: [newTask, ...s.tasks] } : s
      )
    )
    return newTask.id
  }, [])

  const handleSave = useCallback((name: string, startFresh: boolean) => {
    setSessions((prev) => [...prev, saveTower(tasks, name)])
    if (startFresh) setTasks([])
    setShowSaveDialog(false)
  }, [tasks])

  const clearAllTimers = useCallback(() => {
    if (holdDetectRef.current) {
      clearTimeout(holdDetectRef.current)
      holdDetectRef.current = null
    }
    if (holdTimerRef.current) {
      clearTimeout(holdTimerRef.current)
      holdTimerRef.current = null
    }
  }, [])

  const cancelHold = useCallback(() => {
    clearAllTimers()
    setCompletingId(null)
    holdActiveRef.current = false
  }, [clearAllTimers])

  // Tap on the stone's text — cancel any pending hold and switch to editing
  const startEdit = useCallback((id: string) => {
    cancelHold()
    gestureRef.current = null
    setEditingId(id)
  }, [cancelHold])

  const finishEdit = useCallback((id: string, text?: string) => {
    if (text) updateTaskText(id, text)
    setEditingId(null)
    // Remember when editing ended so the blur-triggering tap
    // doesn't also toggle the stone's expanded state
    lastEditEndRef.current = Date.now()
  }, [updateTaskText])

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>, id: string, index: number, isCompleted: boolean) => {
      if (editingId) {
        pointerDownTimeRef.current = Date.now()
        return
      }
      if (expandedId) {
        // Still record time so handlePointerUp can detect a tap-to-close
        pointerDownTimeRef.current = Date.now()
        return
      }
      if (e.pointerType === "mouse" && e.button !== 0) return
      if (gestureRef.current?.phase === "drag") return
      clearAllTimers()
      pointerDownTimeRef.current = Date.now()
      holdActiveRef.current = false
      gestureRef.current = {
        id,
        index,
        pointerId: e.pointerId,
        isMouse: e.pointerType === "mouse",
        canDrag: !isCompleted,
        startX: e.clientX,
        startY: e.clientY,
        phase: "pending",
        el: e.currentTarget,
        originY: e.clientY,
        startScroll: 0,
        lastY: e.clientY,
        over: index,
      }

      // Only start hold-to-complete for non-completed stones. The fill
      // itself is a CSS transition inside <Stone>; here we only time it.
      if (!isCompleted) {
        holdDetectRef.current = setTimeout(() => {
          holdDetectRef.current = null
          if (gestureRef.current?.id !== id || gestureRef.current.phase !== "pending") return
          gestureRef.current.phase = "hold"
          holdActiveRef.current = true
          setCompletingId(id)
          holdTimerRef.current = setTimeout(() => {
            holdTimerRef.current = null
            completeTask(id)
          }, HOLD_FILL_MS)
        }, HOLD_DELAY_MS)
      }
    },
    [expandedId, editingId, completeTask, clearAllTimers]
  )

  // Move the dragged stone with the pointer and work out which slot it is over
  const updateDrag = useCallback((clientY: number) => {
    const g = gestureRef.current
    const stack = stackRef.current
    if (!g || g.phase !== "drag" || !g.el || !stack) return
    g.lastY = clientY
    const step = STONE_STEP * scaleRef.current
    const count = tasksRef.current.length
    const raw = clientY - g.originY + (stack.scrollTop - g.startScroll)
    const min = -g.index * step - step * 0.25
    const max = (count - 1 - g.index) * step + step * 0.25
    const offset = Math.min(max, Math.max(min, raw))
    g.el.style.setProperty("--drag-y", `${offset}px`)
    const over = Math.min(count - 1, Math.max(0, g.index + Math.round(offset / step)))
    if (over !== g.over) {
      g.over = over
      setDragOverIndex(over)
    }
  }, [])

  const startDrag = useCallback(
    (clientY: number) => {
      const g = gestureRef.current
      const stack = stackRef.current
      if (!g || !g.el || !stack) return
      cancelHold()
      g.phase = "drag"
      g.originY = clientY
      g.lastY = clientY
      g.startScroll = stack.scrollTop
      g.over = g.index
      try {
        g.el.setPointerCapture(g.pointerId)
      } catch {
        // pointer already gone — the drag ends on the next up/cancel
      }
      setDragIndex(g.index)
      setDragOverIndex(g.index)

      // Scroll the tower when the stone is held near the top or bottom edge
      const tick = () => {
        const cur = gestureRef.current
        if (!cur || cur.phase !== "drag") {
          autoScrollRef.current = null
          return
        }
        const rect = stack.getBoundingClientRect()
        const edge = 72
        let delta = 0
        if (cur.lastY < rect.top + edge) delta = -Math.ceil((rect.top + edge - cur.lastY) / 8)
        else if (cur.lastY > rect.bottom - edge) delta = Math.ceil((cur.lastY - (rect.bottom - edge)) / 8)
        if (delta !== 0) {
          const before = stack.scrollTop
          stack.scrollTop = before + Math.max(-10, Math.min(10, delta))
          if (stack.scrollTop !== before) updateDrag(cur.lastY)
        }
        autoScrollRef.current = requestAnimationFrame(tick)
      }
      autoScrollRef.current = requestAnimationFrame(tick)
    },
    [cancelHold, updateDrag]
  )

  const endDrag = useCallback(
    (commit: boolean) => {
      const g = gestureRef.current
      if (!g || g.phase !== "drag") return
      gestureRef.current = null
      if (autoScrollRef.current !== null) {
        cancelAnimationFrame(autoScrollRef.current)
        autoScrollRef.current = null
      }
      try {
        g.el?.releasePointerCapture(g.pointerId)
      } catch {
        // capture already released
      }
      // Every stone glides from where it is now to its final slot
      snapshotPositions()
      const from = g.index
      const to = g.over
      if (commit && from !== to) {
        setTasks((prev) => {
          const next = [...prev]
          const [moved] = next.splice(from, 1)
          next.splice(to, 0, moved)
          return next
        })
      }
      setDragIndex(null)
      setDragOverIndex(null)
    },
    [snapshotPositions]
  )

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const g = gestureRef.current
      if (!g || g.pointerId !== e.pointerId) return
      if (g.phase === "drag") {
        updateDrag(e.clientY)
        return
      }
      if (g.phase === "cancelled") return
      const moved = Math.hypot(e.clientX - g.startX, e.clientY - g.startY)
      if (moved < DRAG_SLOP_PX) return
      // Mouse: dragging starts as soon as the stone is pulled.
      // Touch: an early move is a scroll, so dragging needs the press-and-hold first.
      if (g.canDrag && (g.isMouse || g.phase === "hold")) {
        startDrag(e.clientY)
      } else if (g.phase === "pending") {
        g.phase = "cancelled"
        clearAllTimers()
      }
    },
    [updateDrag, startDrag, clearAllTimers]
  )

  const handlePointerUp = useCallback(
    (id: string) => {
      if (gestureRef.current?.phase === "drag") {
        endDrag(true)
        return
      }
      gestureRef.current = null
      const duration = Date.now() - pointerDownTimeRef.current
      clearAllTimers()

      if (!holdActiveRef.current && duration < 300) {
        // Short tap -- toggle expand for any stone (completed or not)
        if (completingId) return
        if (removingRef.current) return
        // Ignore the tap that just dismissed an inline edit (input blur)
        if (Date.now() - lastEditEndRef.current < 400) return
        setExpandedId((prev) => (prev === id ? null : id))
      }

      if (holdActiveRef.current) {
        // Hold released early -- cancel; the fill drains back down
        setCompletingId(null)
      }

      holdActiveRef.current = false
    },
    [completingId, clearAllTimers, endDrag]
  )

  const handlePointerCancel = useCallback(() => {
    if (gestureRef.current?.phase === "drag") {
      endDrag(false)
      return
    }
    gestureRef.current = null
    cancelHold()
  }, [endDrag, cancelHold])

  if (showArchive) {
    const selectedSession = selectedSessionId
      ? sessions.find((s) => s.id === selectedSessionId)
      : null

    if (selectedSession) {
      return (
        <TowerDetailScreen
          session={selectedSession}
          onBack={() => setSelectedSessionId(null)}
          onAddTask={(text) => addTaskToSession(selectedSession.id, text)}
        />
      )
    }

    return (
      <ArchiveScreen
        sessions={sessions}
        onBack={() => {
          setShowArchive(false)
          setSelectedSessionId(null)
        }}
        onSelectSession={setSelectedSessionId}
      />
    )
  }

  return (
    <div
      className="flex flex-col h-full relative"
      style={{ backgroundColor: "#F7F5F0" }}
    >
      {/* Save button — top-left, visible when tower has stones */}
      {tasks.length > 0 && (
        <button
          onClick={() => setShowSaveDialog(true)}
          className="absolute top-6 left-6 text-foreground hover:opacity-60 transition-opacity z-10"
          style={{ fontSize: "11px", letterSpacing: "0.04em" }}
          aria-label="Save tower"
        >
          Save
        </button>
      )}

      {/* Archive link */}
      {sessions.length > 0 && (
        <button
          onClick={() => setShowArchive(true)}
          className="absolute top-6 right-6 text-foreground hover:opacity-60 transition-opacity z-10"
          style={{ fontSize: "11px", letterSpacing: "0.04em" }}
          aria-label="View completed towers"
        >
          Towers
        </button>
      )}

      <SaveTowerDialog
        open={showSaveDialog}
        stoneCount={tasks.length}
        completedCount={tasks.filter((t) => !!t.completedAt).length}
        onSave={handleSave}
        onCancel={() => setShowSaveDialog(false)}
      />

      {/* Stone stack area */}
      <div
        ref={stackRef}
        className="flex-1 overflow-y-auto"
        style={{ minHeight: 0 }}
        onClick={(e) => {
          if (e.target === e.currentTarget && expandedId) {
            setExpandedId(null)
          }
        }}
      >
        {tasks.length === 0 ? (
          <div className="flex items-center justify-center h-full">
            <p className="text-foreground opacity-30" style={{ fontSize: "13px" }}>
              No stones yet
            </p>
          </div>
        ) : (() => {
          const PAD_TOP = TOWER_PAD_TOP * scale
          const STEP = STONE_STEP * scale
          const towerH = getTowerHeight(tasks.length, scale)

          return (
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                justifyContent: "flex-end",
                minHeight: "100%",
                paddingTop: fallPadPx,
                transition: newStoneId ? "none" : "padding-top 0.35s ease",
              }}
            >
            <div
              ref={towerRef}
              style={{ position: "relative", width: "100%", height: towerH, transformOrigin: "bottom center" }}
            >
              {tasks.map((task, i) => {
                const isCompleted = !!task.completedAt
                const topPos = PAD_TOP + i * STEP
                // While dragging, the stones between the dragged stone's
                // origin and the slot it hovers over step aside
                let shift = 0
                if (dragIndex !== null && dragOverIndex !== null && i !== dragIndex) {
                  if (dragIndex < dragOverIndex && i > dragIndex && i <= dragOverIndex) shift = -STEP
                  if (dragOverIndex < dragIndex && i >= dragOverIndex && i < dragIndex) shift = STEP
                }
                const isDragged = dragIndex === i
                return (
                  <div
                    key={task.id}
                    data-stone={task.id}
                    className="flex flex-col items-center"
                    style={{
                      position: "absolute",
                      top: topPos,
                      left: 0,
                      right: 0,
                      zIndex: isDragged || task.id === newStoneId ? tasks.length + 10 : tasks.length - i,
                      // Position changes are animated with FLIP transforms
                      // (see snapshotPositions), never by transitioning `top`
                      transform: isDragged
                        ? "translateY(var(--drag-y, 0px))"
                        : `translateY(${shift}px)`,
                      transition:
                        dragIndex !== null && !isDragged
                          ? `transform 0.32s ${EASE_SETTLE}`
                          : "none",
                      touchAction: "pan-y",
                      WebkitTouchCallout: "none",
                    }}
                    onPointerDown={(e) => handlePointerDown(e, task.id, i, isCompleted)}
                    onPointerMove={handlePointerMove}
                    onPointerUp={() => handlePointerUp(task.id)}
                    onPointerLeave={() => {
                      const phase = gestureRef.current?.phase
                      if (phase === "drag") return
                      if (holdActiveRef.current) {
                        gestureRef.current = null
                        cancelHold()
                      }
                    }}
                    onPointerCancel={handlePointerCancel}
                    onContextMenu={(e) => e.preventDefault()}
                  >
                    <div
                      data-stone-inner={task.id}
                      className={task.id === fallingId ? "stone-fall" : ""}
                      style={
                        task.id === newStoneId
                          ? ({
                              "--fall-dur": `${640 + (hashString(task.id) % 160)}ms`,
                              "--fall-from": `${fallFromPx}px`,
                            } as React.CSSProperties)
                          : undefined
                      }
                    >
                      <Stone
                        id={task.id}
                        text={task.text}
                        createdAt={task.createdAt}
                        scale={scale}
                        isExpanded={expandedId === task.id}
                        isFaded={expandedId !== null && expandedId !== task.id}
                        isCompleting={completingId === task.id}
                        holdMs={HOLD_FILL_MS}
                        celebrate={justCompletedId === task.id}
                        isCompleted={isCompleted}
                        isDragging={isDragged}
                        isEditing={editingId === task.id}
                        onStartEdit={!isCompleted ? () => startEdit(task.id) : undefined}
                        onSubmitEdit={(text) => finishEdit(task.id, text)}
                        onCancelEdit={() => finishEdit(task.id)}
                      />

                      {expandedId === task.id && (
                        <StoneDetail
                          task={task}
                          onDelete={() => removeTask(task.id)}
                          onClose={() => setExpandedId(null)}
                        />
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
            </div>
          )
        })()}
      </div>

      {/* Add stone area */}
      <div
        className="app-footer relative flex flex-col items-center justify-start"
        style={{ paddingTop: "4px", flexShrink: 0 }}
      >
        {undoAction && (
          <button
            onClick={performUndo}
            className="text-foreground"
            style={{
              position: "absolute",
              top: "-26px",
              left: "50%",
              transform: "translateX(-50%)",
              fontSize: "11px",
              letterSpacing: "0.04em",
              opacity: undoVisible ? 0.6 : 0,
              transition: "opacity 0.25s ease",
              zIndex: 10,
            }}
            aria-label={
              undoAction.kind === "delete" ? "Undo delete" : "Undo complete"
            }
          >
            undo
          </button>
        )}
        <AddStoneButton onAdd={addTask} />

        {tasks.length > 0 && tasks.filter(t => !t.completedAt).length > 0 && (
          <p
            className="mt-4 text-foreground"
            style={{
              fontSize: "10px",
              letterSpacing: "0.02em",
              // Fade rather than unmount: removing the hint mid-hold shrinks
              // the footer, shifts the bottom-anchored tower under the pointer,
              // and the resulting pointerleave cancels the hold
              opacity: !expandedId && !completingId ? 0.2 : 0,
              transition: "opacity 0.2s ease",
            }}
          >
            hold to complete
          </p>
        )}
      </div>
    </div>
  )
}
