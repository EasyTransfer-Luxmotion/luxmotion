"use client"

import { useEffect, useRef } from "react"

/* Each step begins at the top: the steps are shorter than the page before
   them, and on a phone «Começar» left the person looking at the footer. */
export function useTopOnStep(step: number) {
  const shown = useRef(step)
  useEffect(() => {
    if (shown.current === step) return
    shown.current = step
    window.scrollTo({ top: 0, behavior: "instant" })
  }, [step])
}
