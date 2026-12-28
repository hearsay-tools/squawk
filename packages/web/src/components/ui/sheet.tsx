"use client"

import * as React from "react"
import { XIcon } from "@/components/design-icons"
import { Dialog as SheetPrimitive } from "radix-ui"

import { PHONE_QUERY, useMediaMatch, useSwipeToClose } from "@/components/use-swipe-to-close"
import { cn } from "@/lib/utils"

import { fitSheetBelowToast } from "./toaster-placement"

/** The sheet's open state, and a close that goes the way Radix's does (`onOpenChange(false)`),
 *  for gestures inside it. */
const SheetCloseContext = React.createContext<{ open: boolean; close: () => void } | null>(null)

function Sheet({
  open: openProp,
  defaultOpen = false,
  onOpenChange,
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Root>) {
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen)
  const controlled = openProp !== undefined
  const onOpenChangeRef = React.useRef(onOpenChange)
  onOpenChangeRef.current = onOpenChange
  const setOpen = React.useCallback((next: boolean) => {
    if (!controlled) setUncontrolledOpen(next)
    onOpenChangeRef.current?.(next)
  }, [controlled])
  const open = controlled ? openProp : uncontrolledOpen
  const value = React.useMemo(() => ({ open, close: () => setOpen(false) }), [open, setOpen])
  return (
    <SheetCloseContext.Provider value={value}>
      <SheetPrimitive.Root data-slot="sheet" open={open} onOpenChange={setOpen} {...props} />
    </SheetCloseContext.Provider>
  )
}

function SheetTrigger({
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Trigger>) {
  return <SheetPrimitive.Trigger data-slot="sheet-trigger" {...props} />
}

function SheetClose({
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Close>) {
  return <SheetPrimitive.Close data-slot="sheet-close" {...props} />
}

function SheetPortal({
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Portal>) {
  return <SheetPrimitive.Portal data-slot="sheet-portal" {...props} />
}

function SheetOverlay({
  className,
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Overlay>) {
  return (
    <SheetPrimitive.Overlay
      data-slot="sheet-overlay"
      className={cn(
        "fixed inset-0 z-50 bg-black/50 motion-safe:data-[state=closed]:animate-out data-[state=closed]:fade-out-0 motion-safe:data-[state=open]:animate-in data-[state=open]:fade-in-0",
        className
      )}
      {...props}
    />
  )
}

type PointerBind = ReturnType<typeof useSwipeToClose>["bind"]

/** Run the consumer's handler, then the gesture's, unless the consumer prevented the default. */
function composeHandlers<E extends React.SyntheticEvent>(theirs: ((event: E) => void) | undefined, ours: (event: E) => void) {
  return (event: E) => {
    theirs?.(event)
    if (!event.defaultPrevented) ours(event)
  }
}

/** One callback ref for several. It returns a cleanup, so React 19 calls it on detach instead
 *  of passing null: each callback ref's own cleanup runs, or it gets null when it returned none. */
function composeRefs<T>(...refs: Array<React.Ref<T> | undefined>) {
  return (node: T | null) => {
    const cleanups = refs.map((ref) => {
      if (typeof ref === "function") return ref(node)
      if (ref) ref.current = node
      return undefined
    })
    return () => {
      refs.forEach((ref, index) => {
        const cleanup = cleanups[index]
        if (typeof cleanup === "function") cleanup()
        else if (typeof ref === "function") ref(null)
        else if (ref) ref.current = null
      })
    }
  }
}

function SheetContent({
  className,
  children,
  side = "right",
  size,
  showCloseButton = true,
  overlayClassName,
  ref,
  style,
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Content> & {
  size?: "task" | undefined
  side?: "top" | "right" | "bottom" | "left" | undefined
  showCloseButton?: boolean
  overlayClassName?: string | undefined
}) {
  const sheet = React.useContext(SheetCloseContext)
  const phone = useMediaMatch(PHONE_QUERY)
  const bottom = side === "bottom"
  // Swipe down to close: bottom sheets on the phone layout, inside a `Sheet` that can close them.
  const swipe = useSwipeToClose({ enabled: bottom && phone && sheet !== null, open: sheet?.open ?? true, onClose: () => sheet?.close() })
  const content = React.useRef<HTMLDivElement>(null)
  const composedRef = React.useMemo(() => composeRefs(ref, swipe.sheetRef, content), [ref, swipe.sheetRef])
  // Reconcile after a drag even if the last notification disappeared during the gesture.
  React.useLayoutEffect(() => {
    if (bottom && content.current && swipe.phase === "idle")
      fitSheetBelowToast(content.current, phone ? document.querySelector('[data-slot="toaster"]') : null)
  }, [bottom, phone, swipe.phase, style?.bottom, style?.maxHeight, style?.maxBlockSize, className])
  const handlers = bottom
    ? (Object.fromEntries(
        (Object.keys(swipe.bind) as Array<keyof PointerBind>).map((key) => [
          key,
          composeHandlers(props[key] as ((event: React.SyntheticEvent) => void) | undefined, swipe.bind[key] as (event: React.SyntheticEvent) => void),
        ])
      ) as Partial<PointerBind>)
    : {}
  return (
    <SheetPortal>
      <SheetOverlay className={overlayClassName} />
      <SheetPrimitive.Content
        ref={composedRef}
        data-slot="sheet-content"
        data-swipe-phase={bottom ? swipe.phase : undefined}
        style={bottom ? { ...style, ...swipe.style } : style}
        className={cn(
          "fixed z-50 flex flex-col gap-4 bg-background shadow-modal transition-colors ease-in-out motion-safe:data-[state=closed]:animate-out data-[state=closed]:duration-300 motion-safe:data-[state=open]:animate-in data-[state=open]:duration-500",
          side === "right" &&
            "inset-y-0 end-0 h-full w-3/4 border-s motion-safe:data-[state=closed]:slide-out-to-right motion-safe:data-[state=open]:slide-in-from-right sm:max-w-sm",
          side === "left" &&
            "inset-y-0 start-0 h-full w-3/4 border-e motion-safe:data-[state=closed]:slide-out-to-left motion-safe:data-[state=open]:slide-in-from-left sm:max-w-sm",
          side === "top" &&
            "inset-x-0 inset-bs-0 h-auto border-be motion-safe:data-[state=closed]:slide-out-to-top motion-safe:data-[state=open]:slide-in-from-top",
          side === "bottom" &&
            "inset-x-0 inset-be-0 h-auto border-bs motion-safe:data-[state=closed]:slide-out-to-bottom motion-safe:data-[state=open]:slide-in-from-bottom",
          size === "task" && "w-full sm:max-w-xl",
          className
        )}
        {...props}
        onPointerDownOutside={(event) => {
          props.onPointerDownOutside?.(event)
          // Using a notification above the sheet is not a request to dismiss the sheet.
          if (bottom && phone && event.target instanceof Element && event.target.closest('[data-slot="toast"]'))
            event.preventDefault()
        }}
        {...handlers}
      >
        {bottom ? (
          // The pull-down handle: decoration; the gesture's start area is the sheet's top TOP_AREA_PX.
          <div data-slot="sheet-grabber" aria-hidden="true" className="mx-auto h-[5px] w-[36px] shrink-0 rounded-[3px] bg-border md:hidden" />
        ) : null}
        {children}
        {showCloseButton && (
          <SheetPrimitive.Close className="absolute inset-bs-4 end-4 rounded-sm opacity-70 ring-offset-background transition-opacity pointer-hover:opacity-100 focus:ring-2 focus:ring-ring focus:ring-offset-2 focus:outline-hidden disabled:pointer-events-none data-[state=open]:bg-secondary">
            <XIcon className="size-4" />
            <span className="sr-only">Close</span>
          </SheetPrimitive.Close>
        )}
      </SheetPrimitive.Content>
    </SheetPortal>
  )
}

function SheetHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sheet-header"
      className={cn("flex flex-col gap-1.5 p-4", className)}
      {...props}
    />
  )
}

function SheetFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sheet-footer"
      className={cn("mbs-auto flex flex-col gap-2 p-4", className)}
      {...props}
    />
  )
}

function SheetTitle({
  className,
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Title>) {
  return (
    <SheetPrimitive.Title
      data-slot="sheet-title"
      className={cn("font-semibold text-foreground", className)}
      {...props}
    />
  )
}

function SheetDescription({
  className,
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Description>) {
  return (
    <SheetPrimitive.Description
      data-slot="sheet-description"
      className={cn("text-sm text-muted-foreground", className)}
      {...props}
    />
  )
}

export {
  Sheet,
  SheetTrigger,
  SheetClose,
  SheetContent,
  SheetHeader,
  SheetFooter,
  SheetTitle,
  SheetDescription,
}
