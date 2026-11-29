import * as React from "react"

const MOBILE_BREAKPOINT = 768
// Tailwind's `lg` — the width at which an in-flow sidebar stops being squeezed.
const DESKTOP_BREAKPOINT = 1024

export function useIsMobile() {
  const getIsMobile = () =>
    typeof window !== "undefined" && window.innerWidth < MOBILE_BREAKPOINT
  const [isMobile, setIsMobile] = React.useState<boolean>(getIsMobile)

  React.useEffect(() => {
    const mql = window.matchMedia(`(max-width: ${MOBILE_BREAKPOINT - 1}px)`)
    const onChange = () => {
      setIsMobile(mql.matches)
    }
    mql.addEventListener("change", onChange)
    setIsMobile(mql.matches)
    return () => mql.removeEventListener("change", onChange)
  }, [])

  return isMobile
}

// The shell's navigation breakpoint. `useIsMobile` (768px) drives the hamburger +
// off-canvas drawer, but the sidebar's own classes return to the layout at `lg`
// (1024px). Between the two, a tablet-width window got neither: no hamburger and
// an off-screen sidebar still holding its column. Use this wherever the layout
// switches on `lg:`.
export function useIsBelowLg() {
  const [belowLg, setBelowLg] = React.useState<boolean>(
    () => typeof window !== "undefined" && window.innerWidth < DESKTOP_BREAKPOINT
  )

  React.useEffect(() => {
    const mql = window.matchMedia(`(max-width: ${DESKTOP_BREAKPOINT - 1}px)`)
    const onChange = () => setBelowLg(mql.matches)
    mql.addEventListener("change", onChange)
    setBelowLg(mql.matches)
    return () => mql.removeEventListener("change", onChange)
  }, [])

  return belowLg
}
