import { unzipSync, strFromU8 } from "fflate"
import { fold, type Person } from "@workspace/convex/convex/lib/guestList"

function delimited(text: string) {
  if (text.length > 2000000) throw new Error("A lista é demasiado grande.")
  const source = text
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .trim()
  const first = source.split("\n", 1)[0] ?? ""
  const sep = first.includes("\t") ? "\t" : first.includes(";") ? ";" : ","
  let cell = "",
    quote = false,
    row: string[] = []
  const table: string[][] = []
  for (let i = 0; i < source.length; i++) {
    const c = source[i]
    if (c === '"' && (quote || !cell)) {
      if (quote && source[i + 1] === '"') {
        cell += '"'
        i++
      } else quote = !quote
    } else if (!quote && (c === sep || c === "\n")) {
      row.push(cell)
      cell = ""
      if (row.length > 256) throw new Error("Demasiadas colunas.")
      if (c === "\n") {
        table.push(row)
        row = []
      }
    } else cell += c
    if (table.length > 5000) throw new Error("Importe até 1 000 convidados de cada vez.")
  }
  if (quote) throw new Error("Verifique as aspas na lista.")
  table.push([...row, cell])
  return table
}

// Read only cell values from the first Excel worksheet. No formula
// evaluation, external references, macros or asset downloads.
function sheet(data: Uint8Array) {
  let bytes = 0
  const files = unzipSync(data, {
    filter: (f) => {
      if (!/^xl\/(sharedStrings\.xml|workbook\.xml|_rels\/workbook\.xml\.rels|worksheets\/sheet\d+\.xml)$/.test(f.name))
        return false
      bytes += f.originalSize
      if (bytes > 8_000_000) throw new Error("A folha de cálculo é demasiado grande.")
      return true
    },
  })
  const xml = (path: string) => {
    const raw = files[path]
    if (!raw) throw new Error("Não foi possível ler a primeira folha. Experimente exportar como CSV.")
    const source = strFromU8(raw)
    if (/<!DOCTYPE|<!ENTITY/i.test(source)) throw new Error("Estrutura de ficheiro inválida.")
    const doc = new DOMParser().parseFromString(source, "application/xml")
    if (doc.querySelector("parsererror")) throw new Error("Ficheiro Excel inválido.")
    return doc
  }
  const list = (el: Document | Element, tag: string) => Array.from(el.getElementsByTagNameNS("*", tag))
  const text = (el: Element) =>
    list(el, "t")
      .map((t) => t.textContent ?? "")
      .join("")
  const strings = files["xl/sharedStrings.xml"] ? list(xml("xl/sharedStrings.xml"), "si").map(text) : []
  const id = list(xml("xl/workbook.xml"), "sheet")[0]?.getAttribute("r:id")
  const sheetPath = list(xml("xl/_rels/workbook.xml.rels"), "Relationship")
    .find((e) => e.getAttribute("Id") === id)
    ?.getAttribute("Target")
  const path = (sheetPath ?? "worksheets/sheet1.xml").replace(/^\/?xl\//, "")
  if (!/^worksheets\/sheet\d+\.xml$/.test(path)) throw new Error("Selecione uma folha de dados.")
  const lines = list(xml("xl/" + path), "row")
  if (lines.length > 5000) throw new Error("Reduza a primeira folha a 1 000 convidados.")
  return lines.map((row) => {
    const cells: string[] = []
    for (const c of list(row, "c")) {
      const letter = c.getAttribute("r")?.match(/^[A-Z]+/)?.[0]
      const index = letter ? [...letter].reduce((n, s) => n * 26 + s.charCodeAt(0) - 64, 0) - 1 : cells.length
      if (index > 255) continue
      const raw = list(c, "v")[0]?.textContent ?? ""
      const type = c.getAttribute("t")
      cells[index] = type === "s" ? (strings[Number(raw)] ?? "") : type === "inlineStr" ? text(c) : raw
    }
    return cells
  })
}

function people(input: string[][]): Person[] {
  const rows = input.filter((r) => r.some((cell) => cell?.trim()))
  if (!rows.length) throw new Error("Não encontrei convidados na lista.")
  const keys = Array.from(rows[0]!, (s) => fold(s ?? ""))
  const index = (...options: string[]) => keys.findIndex((k) => options.includes(k))
  const name = index(
    "nome",
    "nome completo",
    "convidado",
    "nome do convidado",
    "passageiro",
    "name",
    "full name",
    "guest",
    "primeiro nome",
    "first name",
  )
  const last = index("apelido", "apelidos", "sobrenome", "last name", "surname")
  const group = index("grupo", "familia", "mesa", "referencia", "group", "family", "table")
  if (name < 0 && (group >= 0 || last >= 0 || keys.some((k) => ["email", "e-mail", "telefone", "telemovel"].includes(k))))
    throw new Error("Indique a coluna dos nomes com o cabeçalho Nome.")
  const result = rows.slice(name < 0 ? 0 : 1).map((r) => ({
    name: [r[name < 0 ? 0 : name], name >= 0 && last >= 0 ? r[last] : ""].filter(Boolean).join(" ").trim(),
    group: group >= 0 ? (r[group]?.trim() ?? "") : "",
  }))
  if (!result.length) throw new Error("Adicione uma pessoa por linha abaixo do cabeçalho.")
  if (result.length > 1000) throw new Error("Importe até 1 000 linhas.")
  return result
}
export const fromText = (text: string) => people(delimited(text))
export async function fromFile(file: File) {
  if (file.size > 2_000_000) throw new Error("O ficheiro deve ter até 2 MB.")
  const bytes = new Uint8Array(await file.arrayBuffer())
  if (/\.xlsx$/i.test(file.name)) return people(sheet(bytes))
  if (!/\.(csv|txt|tsv)$/i.test(file.name)) throw new Error("Use um ficheiro .xlsx ou .csv.")
  let value: string
  try {
    value = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  } catch {
    value = new TextDecoder("windows-1252").decode(bytes)
  }
  return fromText(value)
}
