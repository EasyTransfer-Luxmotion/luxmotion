// No localized layout or cookies for a missing file.
export function GET() {
  return new Response(null, { status: 404 })
}
