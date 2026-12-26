/** The fill, ink and weight that a selected row of a section list shares with a selected task row. No
 *  teal: the brand accent stays out of these lists. */
export const SIDEBAR_SELECTED_CLASS = 'bg-sidebar-row-selected text-foreground font-medium hover:bg-sidebar-row-selected'

/*
 * The per-page section lists (#622): Settings, GitHub and Git all build their body from these,
 * so the three cannot drift apart. Numbers are the design board's (`cezarion-session.pen`,
 * "Sidebar v3 · per-project views" and "Sidebar v4 · project rail"), in fixed px so a density
 * that shrinks `--spacing` cannot shrink a list the mockups draw at one size.
 *
 * The body is a column with 12px between its children (the heading bar and each group); the page's
 * first column (`components/section-page.css`) pads it. A group is a column of rows 1px apart, led by
 * its label (2px above, 4px below the text).
 */
export const SIDEBAR_LIST_BODY_CLASS = 'flex flex-col gap-[12px]'
export const SIDEBAR_LIST_GROUP_CLASS = 'flex flex-col gap-px'
export const SIDEBAR_LIST_UNLABELLED_GROUP_CLASS = 'flex flex-col gap-px'
export const SIDEBAR_LIST_GROUP_LABEL_CLASS = 'truncate px-[10px] pt-[2px] pb-[4px] text-xs font-medium text-soft-foreground'
/** A 32px row: 15px icon, 13px label, 10px padding and gap. Add the hover, or a disabled look. */
export const SIDEBAR_LIST_ROW_CLASS = 'group flex h-[32px] items-center gap-[10px] rounded-[6px] px-[10px] text-[13px] text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring'
export const SIDEBAR_LIST_ROW_HOVER_CLASS = 'hover:bg-sidebar-row-hover hover:text-foreground'
export const SIDEBAR_LIST_ICON_CLASS = 'size-[15px] shrink-0 text-soft-foreground group-aria-[current=page]:text-foreground'
export const SIDEBAR_LIST_COUNT_CLASS = 'ml-auto text-xs tabular-nums text-soft-foreground'

/*
 * A view's sections as a phone pill strip (hearsay-tools/squawk#5169): one row above the open list
 * that scrolls sideways, so the list itself keeps the first screen. Each pill is a 44px tap
 * target; the open one (`aria-current="page"`) takes the sidebar's selected fill. The focus ring
 * sits inside the pill, because the strip's scroll box clips anything outside it.
 */
export const SCREEN_PILL_STRIP_CLASS = 'flex min-w-0 gap-[6px] overflow-x-auto [scrollbar-width:none]'
export const SCREEN_PILL_CLASS = 'inline-flex min-h-tap shrink-0 items-center gap-[6px] rounded-full border border-border px-[12px] text-[13px] font-medium whitespace-nowrap text-muted-foreground hover:bg-sidebar-row-hover hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring aria-[current=page]:border-transparent aria-[current=page]:bg-sidebar-row-selected aria-[current=page]:text-foreground'
export const SCREEN_PILL_COUNT_CLASS = 'text-[12px] tabular-nums text-soft-foreground'

/** The row of every phone bottom-sheet menu: 50 px high, an 18 px icon, then the label. */
export const SHEET_ROW_CLASS =
  'flex h-[50px] min-h-tap w-full items-center gap-[14px] rounded-[10px] px-[10px] text-[14.5px] text-foreground hover:bg-sidebar-row-hover focus-visible:outline-2 focus-visible:outline-ring [&_svg]:size-[18px] [&_svg]:shrink-0 [&_svg]:text-muted-foreground'
