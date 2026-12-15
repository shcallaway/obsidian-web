const label = document.querySelector("#build-status")
const format = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" })
const deadline = Date.now() + 3 * 60_000
const pause = () => new Promise((resolve) => setTimeout(resolve, 10_000))

while (Date.now() < deadline) {
  try {
    const response = await fetch("/status.json", { cache: "no-store", signal: AbortSignal.timeout(5_000) })
    if (!response.ok) throw new Error("Status unavailable")
    const status = await response.json()
    const finished = Date.parse(status.build?.finishedAt)
    const last = Number.isFinite(finished) ? `Last published at ${format.format(finished)}.` : "No build published yet."
    const state = status.state === "building" ? " Building now."
      : status.lastError || status.state === "build-failed" ? " The latest build failed." : ""
    const message = last + state
    if (label.textContent !== message) label.textContent = message
  } catch {
    label.textContent = "Build status is unavailable."
  }
  try {
    const response = await fetch(location.href, { method: "HEAD", cache: "no-store", signal: AbortSignal.timeout(5_000) })
    if (response.ok) {
      location.reload()
      break
    }
  } catch {
    // Keep the original 404 visible on a transient network failure.
  }
  await pause()
}
