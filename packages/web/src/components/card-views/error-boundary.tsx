import { Component, type ErrorInfo, type ReactNode } from 'react'

interface CardViewErrorBoundaryProps {
  /** Resets the error state whenever the card or resolved view changes. */
  resetKey: string
  fallback: ReactNode
  children: ReactNode
}

interface CardViewErrorBoundaryState {
  failedKey: string | undefined
}

/**
 * Catches render errors inside a registered card view and falls back to the generic `fields`
 * view so the card still submits. Event-handler errors are not caught here.
 */
export class CardViewErrorBoundary extends Component<CardViewErrorBoundaryProps, CardViewErrorBoundaryState> {
  override state: CardViewErrorBoundaryState = { failedKey: undefined }

  static getDerivedStateFromError(): Partial<CardViewErrorBoundaryState> {
    return { failedKey: '__pending__' }
  }

  static getDerivedStateFromProps(
    props: CardViewErrorBoundaryProps,
    state: CardViewErrorBoundaryState,
  ): Partial<CardViewErrorBoundaryState> | null {
    if (state.failedKey === '__pending__') return { failedKey: props.resetKey }
    if (state.failedKey !== undefined && state.failedKey !== props.resetKey) return { failedKey: undefined }
    return null
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Fallback renders the generic fields view without crashing the dock.
  }

  override render(): ReactNode {
    if (this.state.failedKey !== undefined) return this.props.fallback
    return this.props.children
  }
}
