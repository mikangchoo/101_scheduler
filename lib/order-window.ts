import {
  getBuFluMelHydrationRates,
  getCordMelphalanSolventVolume,
  getCordMmfDoseMg,
  round,
  type CalcResult,
} from "@/lib/calc"
import { getDose, type DoseOverrides } from "@/lib/dose-overrides"
import { buildRegimenLines, type RenderLine } from "@/lib/regimen-render"
import { BUEAM_ID, isAlloRegimen, isBufluAtgRegimen } from "@/lib/regimens"
import {
  buildMelphalanHydrationTimes,
  BUEAM_CYTARABINE_DAYS,
  BUEAM_CYTARABINE_DURATION_MINUTES,
  BUEAM_MELPHALAN_DAY,
  BUEAM_MELPHALAN_DURATION_MINUTES,
  BUFLUMEL_MELPHALAN_DAYS,
  getOrderMedsForDay,
  getCalculatedHydrationTimes,
  getFirstChemoDay,
  getFirstConditioningDay,
  getTacrolimusInfusionDisplay,
  hasChemoForDay,
  type OrderTimeOverrides,
  type OrderMedWithMeta,
} from "@/lib/order-schedule"
import { DEFAULT_SCHEDULE_SETTINGS, fromMinutes, toMinutes, type ScheduleSettings } from "@/lib/schedule-settings"

/**
 * 오더창 = 레지멘 전문(기울임체) + 실제 처방 오더(정자 + 수행시간)
 * 레지멘 라인 아래에 해당 라인에서 파생된 오더를 붙여서 렌더한다.
 */
export type OrderWindowRow =
  | { kind: "regimen"; key: string; line: RenderLine }
  | { kind: "med"; key: string; med: OrderMedWithMeta }

/**
 * 동의서 응답은 첫 항암 투약일에만 적용.
 * 이후 날짜는 기본 시작시간 + 일자별 "항암제 당기기" 설정을 사용한다.
 */
export function effectiveSettings(
  settings: ScheduleSettings,
  day: number,
  firstDay: number,
): ScheduleSettings {
  const pullForward = settings.pullForward ?? {}
  if (day < firstDay) {
    return {
      ...DEFAULT_SCHEDULE_SETTINGS,
      pullForward,
      donorType: settings.donorType,
    }
  }
  // 첫날 이후에도 동의서/시작시간 선택을 그대로 유지 → 전일 투약시간과 연동
  return { ...settings, pullForward }
}

/* ------------------------------------------------------------------ *
 * 기울임체 레지멘 텍스트 정리
 *  얼음 / EKG / ch 등 "오더 실행 정보"는 오더 행의 수행시간 옆에만 표기
 * ------------------------------------------------------------------ */

const STRIP_PATTERNS: RegExp[] = [
  /\s*\(\s*얼음[^)]*\)/g,
  /\s*\[\s*얼음[^\]]*\]/g,
  /\s*,?\s*얼음\s*(\/\s*)?/g,
  /\s*\(\s*EKG[^)]*\)/g,
  /\s*,?\s*EKG\s*(monitoring)?/g,
  /\s*\d+(\.\d+)?\s*~?\s*\d*\s*(?:cc\/hr|ch)\b/g,
]

function stripOrderInfo(text: string): string {
  let out = text
  for (const re of STRIP_PATTERNS) out = out.replace(re, "")
  return out.replace(/\s{2,}/g, " ").replace(/\s+([,.)])/g, "$1").trimEnd()
}

function sanitizeLine(line: RenderLine): RenderLine {
  if (line.segments) {
    const segments = line.segments
      .map((s) => ({ ...s, text: stripOrderInfo(s.text) }))
      .filter((s) => s.text.trim().length > 0)
    return { ...line, segments }
  }
  if (line.text) return { ...line, text: stripOrderInfo(line.text) }
  return line
}

/** med id → 레지멘 라인 매칭 키워드 */
const ANCHORS: { test: (id: string) => boolean; keywords: string[] }[] = [
  { test: (id) => id.startsWith("thiotepa"), keywords: ["Thiotepa"] },
  { test: (id) => id === "tbi", keywords: ["Total Body Irradiation", "TBI 300rad"] },
  { test: (id) => id === "tbi-acetaminophen", keywords: ["Acetaminophen 650mg"] },
  { test: (id) => id === "tbi-diazepam", keywords: ["diazepam 10mg", "Diazepam 10mg"] },
  { test: (id) => id === "tbi-hydrocortisone", keywords: ["Hydrocortisone 100mg"] },
  { test: (id) => id === "tbi-metoclopramide", keywords: ["Metoclopramide 10mg"] },
  { test: (id) => id.startsWith("busulfan"), keywords: ["Busulfan"] },
  { test: (id) => id.startsWith("etoposide"), keywords: ["Etoposide"] },
  { test: (id) => id.includes("levetiracetam-loading"), keywords: ["Levetiracetam 1500mg", "Levetriacetam  1500mg", "투약 3-4시간 전"] },
  { test: (id) => id.includes("levetiracetam-500mg") || id.startsWith("levetiracetam 500mg"), keywords: ["다음날부터 500mg", "500mg  PO bid", "Levetiracetam", "Keppra"] },
  { test: (id) => id.startsWith("levetiracetam 1g"), keywords: ["Levetiracetam 1500mg", "Keppra"] },
  { test: (id) => id === "ptcy", keywords: ["PTCy", "Cyclophosphamide"] },
  { test: (id) => id === "cyclophosphamide-fc", keywords: ["Cyclophosphamide"] },
  { test: (id) => id.startsWith("cyclophosphamide"), keywords: ["Cyclophosphamide"] },
  { test: (id) => id.startsWith("palonosetron"), keywords: ["Palonosetron"]
   },
  { test: (id) => id.startsWith("granisetron-po"), keywords: ["Granisetron", "Serotonin antagnoist PO", "Serotonin antagonist PO", "serotonin antagonist PO"]},
  { test: (id) => id.startsWith("aprepitant 125mg"), keywords: ["aprepitant 125mg", "Aprepitant 125mg"] },
  { test: (id) => id.startsWith("aprepitant 80mg"), keywords: ["aprepitant 80mg", "Aprepitant 80mg"] },
  {
    test: (id) => id.startsWith("granisetron-iv"),
    keywords: ["Granisetron", "Serotonin antagonist IV", "serotonin antagonist IV"],
  },
  { test: (id) => id.startsWith("mesna"), keywords: ["Mesna"] },
  { test: (id) => id.startsWith("hydration-high"), keywords: ["3L/m²/day", "3 L/m²/day", "3L/m2/day", "3 L/m2/day"] },
  { test: (id) => id.startsWith("hydration-low"), keywords: ["1.5L/m²/day", "1.5 L/m²/day", "1.5L/m2/day", "1.5 L/m2/day"] },
  { test: (id) => id.startsWith("hyd"), keywords: ["hydration", "Hydration", "cc/hr"] },
  { test: (id) => id.startsWith("hydration"), keywords: ["hydration", "Hydration"] },
  { test: (id) => id.startsWith("furosemide 20mg"), keywords: ["furosemide 20mg", "Furosemide 20mg"] },
  { test: (id) => id.startsWith("furosemide 10mg"), keywords: ["furosemide 10mg", "Furosemide 10mg"] },
  { test: (id) => id.startsWith("urine-output"), keywords: ["check urine output", "Check urine output"] },
  { test: (id) => id.startsWith("citopcin"), keywords: ["Ciprofloxacin"] },
  { test: (id) => id.startsWith("acyclovir"), keywords: ["acyclovir", "Acyclovir"] },
  { test: (id) => id.startsWith("ursa"), keywords: ["UDCA"] },
  { test: (id) => id.startsWith("mycamine"), keywords: ["Micafungin", "micafungin", "mycafungin"] },
  { test: (id) => id.startsWith("zyprexa"), keywords: ["Olanzapine"] },
  { test: (id) => id.startsWith("melphalan"), keywords: ["Melphalan"] },
  { test: (id) => id.startsWith("dexamethasone 12mg"), keywords: ["dexamethasone 12mg", "Dexamethasone 12mg", "dexa 12mg", "Dexa 12mg"] },
  { test: (id) => id.startsWith("dexamethasone 10mg"), keywords: ["dexamethasone 10mg", "Dexamethasone 10mg", "dexa 10mg", "Dexa 10mg"] },
  { test: (id) => id.startsWith("dexamethasone 8mg"), keywords: ["dexamethasone 8mg", "Dexamethasone 8mg", "dexa 8mg", "Dexa 8mg"] },
  { test: (id) => id.startsWith("fludarabine"), keywords: ["Fludarabine"] },
  { test: (id) => id.startsWith("mtx"), keywords: ["MTX", "Methotrexate"] },
  { test: (id) => id.startsWith("atg"), keywords: ["ATG (Rabbit", "ATG"] },
  { test: (id) => id.startsWith("mpred"), keywords: ["Methylprednisolone", "methylprednisolone", "M-pred"] },
  { test: (id) => id === "acetaminophen-atg-tbi-cy", keywords: ["Acetaminophen 600mg"] },
  { test: (id) => id === "chlorpheniramine-atg-tbi-cy", keywords: ["Chlorpheniramin 4mg", "Chlorpheniramine 4mg"] },
  { test: (id) => id === "hydrocortisone-atg-tbi-cy", keywords: ["Hydrocortisone 50mg"] },
  { test: (id) => id.startsWith("acetaminophen"), keywords: ["Acetaminophen"] },
  { test: (id) => id.startsWith("chlorpheniramine"), keywords: ["Chlorpheniramine"] },
  { test: (id) => id.startsWith("hydrocortisone"), keywords: ["Hydrocortisone"] },
  { test: (id) => id.startsWith("hydroxyzine"), keywords: ["Hydroxyzine"] },
  { test: (id) => id.startsWith("cyclosporine"), keywords: ["Cyclosporin A", "Cyclosporine"] },
  { test: (id) => id.startsWith("tacrolimus"), keywords: ["Tacrolimus"] },
  { test: (id) => id.startsWith("ivig"), keywords: ["IVIg 500mg/kg", "IVIg"] },
  { test: (id) => id.startsWith("letermovir"), keywords: ["letermovir", "Letermovir"] },
  { test: (id) => id.startsWith("tmp-smx"), keywords: ["TMP/SMX"] },
  { test: (id) => id.startsWith("fluconazole"), keywords: ["fluconazole", "Fluconazole"] },
  { test: (id) => id.startsWith("mmf"), keywords: ["Mycophenolate mofetil", "Mycophenolate"] },
  { test: (id) => id.startsWith("stemcell"), keywords: ["Stem cell infusion"] },
]

/**
 * 신규 레지멘은 설명/선택 헤더에도 약제명이 반복되므로 키워드 검색만으로는
 * 계산 세그먼트가 없는 앞줄에 잘못 붙을 수 있다. 실제 처방 행은 source id로
 * 우선 연결하고, 기존 레지멘만 아래 키워드 fallback을 사용한다.
 */
const SOURCE_LINE_ID_BY_MED_ID: Record<string, string> = {
  "pantoprazole-batg": "vitk",
  "levetiracetam 500mg": "levetiracetam",
  "levetiracetam-loading-batg": "levetiracetam",
  "levetiracetam-loading-500mg-batg": "levetiracetam",
  "levetiracetam-500mg-batg": "levetiracetam-maintenance-batg",
  "levetiracetam-loading-ptcy": "levetiracetam",
  "levetiracetam-loading-500mg-ptcy": "levetiracetam",
  "levetiracetam-500mg-ptcy": "levetiracetam-maintenance-ptcy",
  "levetiracetam-loading-500mg-buflumel": "levetiracetam-loading-buflumel",
  "granisetron-ptcy": "ae-ptcy-iv",
  "granisetron-ptcy-post": "ae-ptcy-post-iv",
  "aprepitant 125mg-ptcy-post": "ae-ptcy-post-iv",
  "aprepitant 80mg-ptcy-post": "ae-ptcy-post-po",
  "grasin-ptcy": "gcsf",
  "grasin-bueam": "gcsf",
  "granisetron-batg": "ae-batg-iv",
  "grasin-batg": "gcsf",
  "acetaminophen-atg": "atg-premed-1hr",
  "hydroxyzine-atg": "atg-premed-1hr",
  "chlorpheniramine-atg": "atg-premed-30min",
  "hydrocortisone-atg": "atg-post-hydrocortisone",
  "cyclosporine-batg": "batg-csa",
  "tacrolimus-batg": "batg-tacrolimus",
  "mtx-d1": "mtx",
  "mtx-d3d6": "mtx",
  "hydration-high-thiobucy": "tbc-furosemide",
  "hydration-low-thiobucy": "tbc-hyd15",
  "furosemide 10mg-thiobucy": "tbc-furosemide",
  "hydration-high-ptcy": "ptcy-furosemide",
  "hydration-low-ptcy": "ptcy-hyd15",
  "furosemide 10mg-ptcy": "ptcy-furosemide",
  "urine-output-ptcy": "ptcy-furosemide",
  "cyclosporine-ptcy": "csa",
  "tacrolimus-ptcy": "tacrolimus",
  "busulfan-bucyeto": "bucyeto-busulfan",
  "etoposide-bucyeto": "bucyeto-etoposide",
  "cyclophosphamide-bucyeto": "bucyeto-cyclophosphamide",
  "levetiracetam-loading-bucyeto": "bucyeto-levetiracetam-loading",
  "levetiracetam-500mg-bucyeto": "bucyeto-levetiracetam-maintenance",
  "mesna-bucyeto": "bucyeto-mesna",
  "furosemide 10mg-bucyeto": "bucyeto-furosemide",
  "hydration-high-bucyeto": "bucyeto-furosemide",
  "hydration-low-bucyeto": "bucyeto-furosemide",
  "urine-output-bucyeto": "bucyeto-furosemide",
  "busulfan-bumel": "bumel-busulfan",
  "levetiracetam-loading-bumel": "bumel-levetiracetam-loading",
  "levetiracetam-500mg-bumel": "bumel-levetiracetam-maintenance",
  "melphalan-bumel": "bumel-melphalan",
  "hydration-high-bumel": "bumel-furosemide",
  "hydration-low-bumel": "bumel-furosemide",
  "furosemide 10mg-bumel": "bumel-furosemide",
  "urine-output-bumel": "bumel-furosemide",
  "ivig-bumel": "bumel-ivig",
  "grasin-bumel": "gcsf",
  "grasin-thiobucy": "gcsf",
  "levetiracetam-loading-500mg-bueam": "levetiracetam-loading-bueam",
  "etoposide-bueam": "cytarabine-bueam",
  "hydration-high-bueam": "furosemide 10mg-bueam",
  "hydration-low-bueam": "furosemide 10mg-bueam",
  "urine-output-bueam": "furosemide 10mg-bueam",
  tbi: "tbi",
  "tbi-acetaminophen": "tbi-premed-acetaminophen",
  "tbi-diazepam": "tbi-premed-diazepam",
  "tbi-hydrocortisone": "tbi-premed-hydrocortisone",
  "tbi-metoclopramide": "tbi-premed-metoclopramide",
  "tbi-diazepam-prn": "tbi-send-patient",
  "cyclophosphamide-tbi-cy": "tbi-cy-cyclophosphamide",
  "mesna-tbi-cy": "tbi-cy-mesna",
  "furosemide 10mg-tbi-cy": "tbi-cy-furosemide",
  "hydration-high-tbi-cy": "tbi-cy-furosemide",
  "hydration-low-tbi-cy": "tbi-cy-furosemide",
  "urine-output-tbi-cy": "tbi-cy-furosemide",
  "atg-tbi-cy": "tbi-cy-atg",
  "mpred-tbi-cy": "tbi-cy-mpred",
  "acetaminophen-atg-tbi-cy": "tbi-cy-atg-premed-1h",
  "hydroxyzine-atg-tbi-cy": "tbi-cy-atg-premed-1h",
  "chlorpheniramine-atg-tbi-cy": "tbi-cy-atg-premed-30m",
  "hydrocortisone-atg-tbi-cy": "tbi-cy-atg-post-hydrocortisone",
  "cyclosporine-tbi-cy": "tbi-cy-csa",
  "tacrolimus-tbi-cy": "tbi-cy-tacrolimus",
  "mtx-d1-tbi-cy": "tbi-cy-mtx",
  "mtx-d3d6-tbi-cy": "tbi-cy-mtx",
  "grasin-tbi-cy": "tbi-cy-gcsf",
  "letermovir-tbi-cy": "tbi-cy-cmv-letermovir",
  "acyclovir-tbi-cy": "tbi-cy-acyclovir",
  "granisetron-iv-d6-tbi-flu-cy-cord": "antiemetic-d6-tbi-flu-cy-cord",
  "aprepitant 125mg-tbi-flu-cy-cord": "antiemetic-d6-tbi-flu-cy-cord",
  "dexamethasone 12mg-tbi-flu-cy-cord": "antiemetic-d6-tbi-flu-cy-cord",
  "aprepitant 80mg-tbi-flu-cy-cord": "antiemetic-d5d4-tbi-flu-cy-cord",
  "granisetron-iv-d3d2-tbi-flu-cy-cord": "antiemetic-d3d2-tbi-flu-cy-cord",
  "granisetron-iv-d1-tbi-flu-cy-cord": "antiemetic-d1-tbi-flu-cy-cord",
  "furosemide 10mg-tbi-flu-cy-cord": "furosemide-tbi-flu-cy-cord",
  "tbi-diazepam-prn-tbi-flu-cy-cord": "tbi-send-patient-tbi-flu-cy-cord",
  "bmt-monitoring-seoul-tbi-flu-cy-cord": "stemcell-cord-tbi-flu-cy-cord",
  "bmt-monitoring-donga-tbi-flu-cy-cord": "stemcell-cord-tbi-flu-cy-cord",
  "stemcell-cord-products-tbi-flu-cy-cord": "stemcell-cord-tbi-flu-cy-cord",
  "stemcell-water-irrigation-tbi-flu-cy-cord": "stemcell-cord-tbi-flu-cy-cord",
  "grasin-tbi-flu-cy-cord": "gcsf-tbi-flu-cy-cord",
  "bmt-monitoring-seoul-buflumel": "stemcell-cord-buflumel",
  "bmt-monitoring-donga-buflumel": "stemcell-cord-buflumel",
  "stemcell-cord-products-buflumel": "stemcell-cord-buflumel",
  "stemcell-water-irrigation-buflumel": "stemcell-cord-buflumel",
  "fludarabine-fc": "fc-fludarabine",
  "cyclophosphamide-fc": "fc-cyclophosphamide",
  "tmp-smx-fc": "fc-tmp-smx",
  "fluconazole-fc": "fc-fluconazole",
  "acyclovir-fc": "fc-acyclovir",
  "granisetron-iv-fc": "fc-antiemetic-iv",
  "granisetron-po-fc": "fc-antiemetic-po",
  "kymirah-cell-infusion-fc": "fc-cell-infusion",
  "stemcell-water-irrigation-fc": "fc-cell-infusion",
  "chlorpheniramine-cell-infusion-fc": "fc-cell-antihistamine",
  "tacenol-cell-infusion-fc": "fc-cell-acetaminophen",
}

function lineText(line: RenderLine): string {
  if (line.segments) return line.segments.map((s) => s.text).join("")
  return line.text ?? ""
}

/** FC D1에서만 오더창에 표시하는 CAR-T infusion 안내. 레지멘 확인 화면에는 포함하지 않는다. */
const FC_D1_ORDER_ONLY_LINES: RenderLine[] = [
  {
    id: "fc-cell-infusion",
    text: "<Cell Infusion>",
    kind: "section",
    italic: true,
    checkbox: false,
  },
  {
    id: "fc-cell-antihistamine",
    text: "Diphenhydramine IV (50mg) or equivalent, infusion 1시간 전(+/-15분)",
    indent: 1,
    italic: true,
    checkbox: false,
  },
  {
    id: "fc-cell-acetaminophen",
    text: "Acetaminophen PO (650mg to 1000mg), infusion 30분 전(+/- 15분)",
    indent: 1,
    italic: true,
    checkbox: false,
  },
  {
    text: "V/S monitoring at infusion 시작(직전)",
    indent: 1,
    italic: true,
    checkbox: false,
  },
  { text: "infusion 종료 시(직후) (+-5분)", indent: 1, italic: true, checkbox: false },
  { text: "infusion 종료 후 30분 (+-10분)", indent: 1, italic: true, checkbox: false },
  { text: "infusion 종료 후 1시간 (+-10분)", indent: 1, italic: true, checkbox: false },
  { text: "infusion 종료 후 2시간 (+-10분)", indent: 1, italic: true, checkbox: false },
  { text: "—> 이후 check V/S q 4ours", indent: 1, italic: true, checkbox: false },
  { text: "", kind: "spacer" },
]

function addOrderOnlyLines(regimenId: string | null, day: number, lines: RenderLine[]): RenderLine[] {
  if (regimenId !== "fc") return lines
  const fcOrderLines = lines.map((line) => {
    if (line.id === "fc-antiemetic-po" && line.segments) {
      return {
        ...line,
        segments: line.segments.map((segment) => ({
          ...segment,
          text: segment.text.replace("D-2,-1,0", "D-2,-1,D1"),
        })),
      }
    }
    return line.text === "D-2,-1,0 serotonin antagonist PO (IV 와 동일 제제 투여)"
      ? { ...line, text: "D-2,-1,D1 serotonin antagonist PO (IV 와 동일 제제 투여)" }
      : line
  })
  if (day !== 1) return fcOrderLines
  const supportiveIndex = fcOrderLines.findIndex((line) => lineText(line).trim() === "Supportive Care")
  if (supportiveIndex < 0) return [...fcOrderLines, ...FC_D1_ORDER_ONLY_LINES]
  return [
    ...fcOrderLines.slice(0, supportiveIndex),
    ...FC_D1_ORDER_ONLY_LINES,
    ...fcOrderLines.slice(supportiveIndex),
  ]
}

function extractDoseText(line: RenderLine, medId: string): string | undefined {
  if (!line.segments) return undefined
  const red = line.segments
    .filter((s) => s.red && /\d/.test(s.text))
    .map((s) => s.text.trim())
    .join(" ")
  const matches = [
    ...red.matchAll(/[\d,]+(?:\.\d+)?\s*(mg|mcg|µg|g|mg\/m2|g\/m2|mg\/m²)/gi),
  ]
  const index = medId.includes("mtx-d3d6") ? 1 : 0
  const doseText = matches[index]?.[0]
  if (medId !== "etoposide-bucyeto" || !doseText) return doseText

  const doseMatch = doseText.match(/([\d,]+(?:\.\d+)?)\s*mg/i)
  if (!doseMatch) return doseText
  const totalMg = Number.parseFloat(doseMatch[1]!.replaceAll(",", ""))
  const halfMg = totalMg / 2
  const halfMl = halfMg / 20
  const format = (value: number) => value.toFixed(2).replace(/\.00$/, "").replace(/(\.\d)0$/, "$1")
  return `${format(halfMg)} mg(${format(halfMl)} mL)`
}

/** Cyclophosphamide 60mg/kg 이상에서만 수행시간에 얼음/EKG를 표시한다. */
function cyclophosphamideTimeNote(
  medName: string,
  line: RenderLine | undefined,
): string | undefined {
  if (!/Cyclophosphamide/i.test(medName) || !line?.segments) return undefined
  const perKg = line.segments.find((segment) => segment.dose?.unit === "mg/kg")
  if (!perKg) return undefined
  const value = Number.parseFloat(perKg.text.replaceAll(",", ""))
  return Number.isFinite(value) && value >= 60 ? "얼음/EKG" : undefined
}

interface SolventDoseDisplay {
  text: string
  calculated: boolean
  note?: string
}

function getCordMelphalanSolventDose(doseMg: number): SolventDoseDisplay | undefined {
  const volumeMl = getCordMelphalanSolventVolume(doseMg)
  if (volumeMl == null) return undefined

  const maxConcentration = 0.45
  return {
    text: `${volumeMl} mL`,
    calculated: true,
    note: volumeMl === 500 && doseMg > volumeMl * maxConcentration
      ? `용량 ÷ NS 부피가 레지멘 농도 기준(${maxConcentration} mg/mL 이하)을 초과합니다.`
      : undefined,
  }
}

function getBuEamMelphalanSolventDose(doseMg: number): SolventDoseDisplay {
  const volumeMl = 500
  const maxConcentration = 0.45
  const needsConfirmation = !Number.isFinite(doseMg) || doseMg <= 0 || doseMg / volumeMl > maxConcentration
  return { text: needsConfirmation ? "확인 필요" : `${volumeMl} mL`, calculated: false }
}

function getCordMmfOrderDisplay(doseMg: number): Pick<OrderMedWithMeta, "name" | "detail" | "firstDoseDetail"> {
  let strengthMg = 500
  let tabletCount = 1
  if (doseMg > 850) {
    tabletCount = 2
  } else if (doseMg > 600) {
    strengthMg = 250
    tabletCount = 3
  }

  const quantity = `${tabletCount} tab [P.O]`
  return {
    name: `Myrept ${strengthMg}mg tab(Mycophenolate mofetil)`,
    detail: `${quantity} q12h wo`,
    firstDoseDetail: `${quantity} daily -1`,
  }
}

function extractCalculatedSolventDose(line?: RenderLine): SolventDoseDisplay | undefined {
  const red = (line?.segments ?? [])
    .filter((segment) => segment.red)
    .map((segment) => segment.text)
    .join(" ")
  const hit = red.match(/[\d,]+(?:\.\d+)?\s*(mL|ml|cc)/)
  return hit ? { text: hit[0], calculated: true } : undefined
}

/** 항암제 라인 및 바로 아래 용매 라인에서 용매량과 계산값 여부를 함께 추출 */
function extractSolventDose(lines: RenderLine[], idx: number): SolventDoseDisplay | undefined {
  for (let i = idx; i <= idx + 3 && i < lines.length; i++) {
    const calculated = extractCalculatedSolventDose(lines[i])
    if (calculated) return calculated
  }

  // 고정 용매량은 표시하되 계산값이 아니므로 정상 글자색을 사용한다.
  for (let i = idx; i <= idx + 3 && i < lines.length; i++) {
    const line = lines[i]
    if (!line) continue
    const hit = lineText(line).match(/([\d,]+(?:\.\d+)?)\s*(mL|ml|cc|L)\b/)
    if (!hit) continue
    const value = Number.parseFloat(hit[1]!.replaceAll(",", ""))
    const unit = hit[2]!.toLowerCase()
    return {
      text: unit === "l" ? `${value * 1000} mL` : `${value} mL`,
      calculated: false,
    }
  }
  return undefined
}

/** 레지멘 annotation(`240 ch`)에서 hydration 속도 추출 */
function extractRateNote(lines: RenderLine[], idx: number): string | undefined {
  for (let i = idx; i <= idx + 2 && i < lines.length; i++) {
    const line = lines[i]
    if (!line) continue
    const src = `${line.annotation ?? ""} ${lineText(line)}`
    const hit = src.match(/([\d,]+(?:\.\d+)?)\s*(?:cc\/hr|ch)\b/i)
    if (hit) return `${hit[1]}ch`
  }
  return undefined
}

function anchorIndex(medId: string, lines: RenderLine[]): number {
  const sourceId = SOURCE_LINE_ID_BY_MED_ID[medId] ?? medId
  const direct = lines.findIndex((line) => line.id === sourceId)
  if (direct >= 0) return direct

  const entry = ANCHORS.find((a) => a.test(medId))
  if (!entry) return -1
  for (const kw of entry.keywords) {
    const idx = lines.findIndex((l) => (l.kind ?? "normal") !== "title" && lineText(l).includes(kw))
    if (idx >= 0) return idx
  }
  return -1
}

interface OvernightOrderCarryover {
  medId: string
  times: string[]
}

/** 자정을 넘긴 수행시간을 다음 날의 레지멘 원문 줄에 전일서명으로 표시한다. */
function addOvernightOrderTimes(lines: RenderLine[], carryovers: OvernightOrderCarryover[]): RenderLine[] {
  if (carryovers.length === 0) return lines

  const timesByIndex = new Map<number, string[]>()
  for (const carryover of carryovers) {
    const index = anchorIndex(carryover.medId, lines)
    if (index < 0) continue
    timesByIndex.set(index, [...(timesByIndex.get(index) ?? []), ...carryover.times])
  }
  if (timesByIndex.size === 0) return lines

  return lines.map((line, index) => {
    const carryoverTimes = timesByIndex.get(index)
    return carryoverTimes
      ? { ...line, orderTimes: [...(line.orderTimes ?? []), ...carryoverTimes] }
      : line
  })
}

function addBuEamEtoposideCarryoverTime(
  lines: RenderLine[],
  carryoverTime: string | undefined,
): RenderLine[] {
  if (!carryoverTime) return lines
  return lines.map((line) =>
    line.id === "etoposide-bueam"
      ? { ...line, orderTimes: [...(line.orderTimes ?? []), carryoverTime] }
      : line,
  )
}

/** 표시 위치를 옮긴 오더도 용량·속도 계산은 자신의 원문 줄에서 읽는다. */
function calculationAnchorIndex(medId: string, lines: RenderLine[]): number {
  const direct = lines.findIndex((line) => line.id === medId)
  return direct >= 0 ? direct : anchorIndex(medId, lines)
}

export interface OrderWindowInput {
  regimenId: string | null
  day: number
  days: number[]
  calc: CalcResult
  doseOverrides: DoseOverrides
  settings: ScheduleSettings
  timeOverrides?: OrderTimeOverrides
}

export interface OrderWindow {
  rows: OrderWindowRow[]
  /** 해당 일자에 실제 처방되는 오더 */
  meds: OrderMedWithMeta[]
  /** 첫 항암 투약일인지 (동의서 질문 노출 조건) */
  isFirstDay: boolean
  /** 이 날짜가 실제 항암 투약일인지 */
  hasChemo: boolean
  /** 실제 첫 항암 투약일 */
  firstChemoDay: number | null
}

function getOvernightOrderCarryovers(input: OrderWindowInput): OvernightOrderCarryover[] {
  if (!input.regimenId) return []
  const firstChemoDay = getFirstChemoDay(input.regimenId)
  if (firstChemoDay == null) return []

  const previousDay = input.day - 1
  const previousMeds = getOrderMedsForDay(
    input.regimenId,
    previousDay,
    effectiveSettings(input.settings, previousDay, firstChemoDay),
    input.days,
    input.settings,
    input.timeOverrides,
  )

  return previousMeds.flatMap((med) => {
    const isBufluAtgMpred = isBufluAtgRegimen(input.regimenId) && med.id === "mpred"
    if (med.scheduleKind !== "mesna" && !isBufluAtgMpred) return []
    const displayedTimes =
      input.timeOverrides?.[`${previousDay}:${med.id}`] ?? med.defaultTimes
    const carryoverTimes = displayedTimes.flatMap((time) => {
      const match = /^((?:[01]\d|2[0-3]):[0-5]\d)\((?:익일|전일서명)\)$/.exec(time)
      return match ? [`${match[1]}(전일서명)`] : []
    })
    return carryoverTimes.length > 0 ? [{ medId: med.id, times: carryoverTimes }] : []
  })
}

function getCordHydrationTimes(input: OrderWindowInput): string[] {
  const { regimenId, day, days, calc, settings, timeOverrides } = input
  const firstChemoDay = getFirstChemoDay(regimenId)
  if (firstChemoDay == null) return []

  const melphalanStarts = BUFLUMEL_MELPHALAN_DAYS.flatMap((melphalanDay) => {
    const meds = getOrderMedsForDay(regimenId, melphalanDay, settings, days, settings, timeOverrides)
    const time = meds.find((med) => med.id === "melphalan-buflumel")?.defaultTimes[0]
    const minute = time == null ? NaN : toMinutes(time)
    return Number.isFinite(minute) ? [{ day: melphalanDay, minute }] : []
  })
  const lastMelphalanDay = Math.max(...BUFLUMEL_MELPHALAN_DAYS)

  return buildMelphalanHydrationTimes(day, melphalanStarts, {
    activeStartDay: firstChemoDay,
    activeEndDay: lastMelphalanDay + 1,
    baselineEndDay: lastMelphalanDay,
    ...getBuFluMelHydrationRates(calc.dosingBsa),
    fourHourBoostMaxRateCcHr: 255,
    roundWindowToHour: false,
    useCalculatedBaselineTimes: true,
    reviewDay: null,
  })
}

const MINUTES_PER_DAY = 24 * 60
const BUEAM_EYE_DROP_TIMES = ["07:00", "11:00", "17:00", "22:00"].map(toMinutes)

function getBuEamFirstDayHydrationStart(settings: ScheduleSettings): number | undefined {
  if (settings.consentReceived !== false) return undefined
  if (settings.noConsentStart === "13:00" || settings.noConsentStart === "13:30") {
    return toMinutes("11:00")
  }
  if (settings.noConsentStart === "16:30" || settings.noConsentStart === "17:30") {
    return toMinutes("13:00")
  }
  return toMinutes("17:00")
}

function getBuEamFirstDayHydrationTimes(rateCcHr: number, startMinute: number): string[] {
  const regularTimes = getCalculatedHydrationTimes(rateCcHr, 0, 0)
  if (regularTimes.length < 2) return [fromMinutes(startMinute)]

  const intervalMinutes = toMinutes(regularTimes[1]!) - toMinutes(regularTimes[0]!)
  const result: string[] = []
  for (let minute = startMinute; minute < MINUTES_PER_DAY; minute += intervalMinutes) {
    result.push(fromMinutes(minute))
  }
  return result
}

/** 실제 항암 시작 시각을 D0 자정 기준 분 단위로 읽는다. */
function getBuEamInfusionStarts(input: OrderWindowInput, medId: string, infusionDays: readonly number[]): number[] {
  const { days, settings, timeOverrides } = input
  const firstChemoDay = getFirstChemoDay(BUEAM_ID)
  if (firstChemoDay == null) return []

  return infusionDays.flatMap((day) => {
    const meds = getOrderMedsForDay(BUEAM_ID, day, effectiveSettings(settings, day, firstChemoDay), days, settings, timeOverrides)
    const times = meds.find((med) => med.id === medId)?.defaultTimes ?? []
    return times.flatMap((time) => {
      const match = /^((?:[01]\d|2[0-3]):[0-5]\d)(?:\((익일|전일)\))?$/.exec(time)
      if (!match) return []
      const [, clock, dayMarker] = match
      const dayOffset = dayMarker === "익일" ? 1 : dayMarker === "전일" ? -1 : 0
      return [(day + dayOffset) * MINUTES_PER_DAY + toMinutes(clock)]
    })
  })
}

/** 시작은 가장 가까운 표준 점안시간을, 종료는 기존 ±2시간 범위를 사용한다. */
function getBuEamEyeDropBoundary(target: number, flexibleStart = false): number {
  const targetDay = Math.floor(target / MINUTES_PER_DAY)
  const tolerance = 2 * 60
  let closest: number | undefined
  for (const day of [targetDay - 1, targetDay, targetDay + 1]) {
    for (const time of BUEAM_EYE_DROP_TIMES) {
      const candidate = day * MINUTES_PER_DAY + time
      const distance = Math.abs(candidate - target)
      if (
        (flexibleStart || distance <= tolerance) &&
        (closest == null || distance < Math.abs(closest - target))
      ) {
        closest = candidate
      }
    }
  }
  return closest ?? target
}

function getBuEamFluorometholoneTimes(input: OrderWindowInput): string[] {
  const starts = getBuEamInfusionStarts(input, "cytarabine-bueam", BUEAM_CYTARABINE_DAYS)
  if (starts.length === 0) return []

  const first = getBuEamEyeDropBoundary(Math.min(...starts) - 12 * 60, true)
  const last = getBuEamEyeDropBoundary(Math.max(...starts) + BUEAM_CYTARABINE_DURATION_MINUTES + MINUTES_PER_DAY)
  const dayStart = input.day * MINUTES_PER_DAY
  const dayEnd = dayStart + MINUTES_PER_DAY

  const scheduled = BUEAM_EYE_DROP_TIMES.map((time) => dayStart + time)
    .filter((time) => time >= first && time <= last)

  // 표준 시각을 쓸 수 없는 첫날과 마지막 날에도 하루에 네 번까지 표시한다.
  if (first >= dayStart && first < dayEnd && !scheduled.includes(first)) {
    if (scheduled.length === BUEAM_EYE_DROP_TIMES.length) scheduled.shift()
    scheduled.unshift(first)
  }
  if (last >= dayStart && last < dayEnd && !scheduled.includes(last)) {
    if (scheduled.length === BUEAM_EYE_DROP_TIMES.length) scheduled.pop()
    scheduled.push(last)
  }
  if (input.day === -5 && scheduled.length === 0) return ["14:00(제공)"]
  return scheduled.map((minute, index) => {
    const time = fromMinutes(minute)
    if (minute === last) return `${time}(end)`
    if (minute === first) return `${time}(점안시작)`
    return index === 0 ? `${time}(점안확인)` : time
  })
}

function getBuEamTransplantTime(input: OrderWindowInput): string | undefined {
  const starts = getBuEamInfusionStarts(input, "melphalan-bueam", [BUEAM_MELPHALAN_DAY])
  if (starts.length === 0) return undefined
  const earliest = Math.max(...starts) + BUEAM_MELPHALAN_DURATION_MINUTES + 2 * MINUTES_PER_DAY
  const result = Math.max(14 * 60, earliest)
  return `${fromMinutes(result)}${result >= MINUTES_PER_DAY ? "(익일)" : ""}`
}

function getBuEamEtoposideCarryoverTime(input: OrderWindowInput): string | undefined {
  if (input.regimenId !== BUEAM_ID) return undefined
  const firstChemoDay = getFirstChemoDay(BUEAM_ID)
  if (firstChemoDay == null) return undefined

  const previousDay = input.day - 1
  const previousMeds = getOrderMedsForDay(
    BUEAM_ID,
    previousDay,
    effectiveSettings(input.settings, previousDay, firstChemoDay),
    input.days,
    input.settings,
    input.timeOverrides,
  )
  const previousTimes = previousMeds.find((med) => med.id === "etoposide-bueam")?.defaultTimes ?? []
  const carryover = previousTimes.find((time) => time.endsWith("(익일)"))
  const clock = carryover?.match(/^((?:[01]\d|2[0-3]):[0-5]\d)\(익일\)$/)?.[1]
  return clock ? `${clock}(전일서명)` : undefined
}

export function buildOrderWindow(input: OrderWindowInput): OrderWindow {
  const { regimenId, day, days, calc, doseOverrides, settings, timeOverrides = {} } = input
  const firstChemoDay = getFirstChemoDay(regimenId)
  const isFirstDay = firstChemoDay != null && day === firstChemoDay
  const hasChemo = hasChemoForDay(regimenId, day)
  const eff = effectiveSettings(settings, day, firstChemoDay ?? day)

  const sourceLines = addBuEamEtoposideCarryoverTime(
    addOvernightOrderTimes(
      addOrderOnlyLines(
        regimenId,
        day,
        buildRegimenLines(regimenId, calc, doseOverrides, settings.donorType),
      ),
      getOvernightOrderCarryovers(input),
    ),
    getBuEamEtoposideCarryoverTime(input),
  )
  const donorGrasinStartDay = regimenId === "buflu-ptcy" ? -5
    : isBufluAtgRegimen(regimenId) ? -4 : undefined
  const donorGrasinTime = settings.donorType === "related" &&
    donorGrasinStartDay != null && day >= donorGrasinStartDay && day <= donorGrasinStartDay + 2
    ? `18:00(#${day - donorGrasinStartDay + 1}도너그라신)`
    : undefined
  const lines = sourceLines.map((line) => sanitizeLine(
    donorGrasinTime && line.kind === "title"
      ? { ...line, orderTimes: [...(line.orderTimes ?? []), donorGrasinTime] }
      : line,
  ))
  const rawMeds = getOrderMedsForDay(
    regimenId,
    day,
    eff,
    days,
    settings,
    timeOverrides,
  )
  const cordHydrationTimes = rawMeds.some((med) => med.id === "hydration-buflumel")
    ? getCordHydrationTimes(input)
    : []
  const buEamEyeDropTimes = rawMeds.some((med) => med.id === "fluorometholone-bueam")
    ? getBuEamFluorometholoneTimes(input)
    : []
  const buEamTransplantTime = rawMeds.some((med) => med.id === "stemcell-auto-bueam")
    ? getBuEamTransplantTime(input)
    : undefined
  const lateStartFirstDayHydrationStart =
    (regimenId === BUEAM_ID || regimenId === "bumel") && day === firstChemoDay
      ? getBuEamFirstDayHydrationStart(settings)
      : undefined
  const scheduledMeds = rawMeds.filter(
    (med) => (med.id !== "hydration-buflumel" || cordHydrationTimes.length > 0) &&
      (med.id !== "fluorometholone-bueam" || buEamEyeDropTimes.length > 0),
  )

  // 레지멘 라인에서 총 용량 추출 후 OrderMed에 주입
  const meds: OrderMedWithMeta[] = scheduledMeds.map((med) => {
    const idx = calculationAnchorIndex(med.id, sourceLines)
    const line = idx >= 0 ? sourceLines[idx] : undefined
    const isCyclophosphamide = /Cyclophosphamide/i.test(med.name)
    const doseText =
      line &&
      med.id !== "acyclovir-tbi-cy" &&
      med.id !== "acyclovir-tbi-flu-cy-cord" &&
      !med.id.startsWith("grasin-") &&
      !med.id.startsWith("mmf")
        ? extractDoseText(line, med.id)
        : undefined
    const isCordMelphalan = med.id === "melphalan-buflumel"
    const tacrolimusInfusion = med.id.startsWith("tacrolimus-") && regimenId && doseText
      ? getTacrolimusInfusionDisplay(round(getDose(regimenId, "tacrolimus_mg_kg_day", doseOverrides) * calc.tbw, 2))
      : undefined
    let solventDose: SolventDoseDisplay | undefined
    if (med.id === "busulfan-buflumel") {
      solventDose = extractCalculatedSolventDose(sourceLines.find((line) => line.id === "busulfan-solvent-buflumel"))
    } else if (isCordMelphalan) {
      solventDose = getCordMelphalanSolventDose(getDose("buflumel", "melphalan_mg_m2", doseOverrides) * calc.dosingBsa)
    } else if (med.id === "melphalan-bueam") {
      solventDose = getBuEamMelphalanSolventDose(getDose(BUEAM_ID, "melphalan_mg_m2", doseOverrides) * calc.dosingBsa)
    } else if (idx >= 0 && med.solvent && med.id !== "etoposide-bucyeto") {
      solventDose = extractSolventDose(sourceLines, idx)
    }
    const dynamicHydration = /^hydration-(high|low)-/.test(med.id)
    const rateNote = dynamicHydration && idx >= 0 ? extractRateNote(sourceLines, idx) : undefined
    let defaultTimes = med.defaultTimes
    if (med.id === "hydration-buflumel") {
      defaultTimes = cordHydrationTimes
    } else if (med.id === "fluorometholone-bueam") {
      defaultTimes = buEamEyeDropTimes
    } else if (buEamTransplantTime && (med.id === "stemcell-auto-bueam" || med.id === "stemcell-premed-bueam")) {
      defaultTimes = [buEamTransplantTime]
    } else if (med.id === "hydration-low-ptcy") {
      defaultTimes = ["00:00", "12:00"]
    } else if (rateNote && dynamicHydration) {
      const hydrationRate = Number.parseFloat(rateNote.replaceAll(",", ""))
      defaultTimes =
        (med.id === "hydration-high-bueam" || med.id === "hydration-high-bumel") &&
        lateStartFirstDayHydrationStart != null
          ? getBuEamFirstDayHydrationTimes(hydrationRate, lateStartFirstDayHydrationStart)
          : getCalculatedHydrationTimes(
              hydrationRate,
              day,
              med.hydrationStartDay ?? day,
            )
    }
    return {
      ...med,
      ...tacrolimusInfusion,
      ...((med.id === "mmf-buflumel" || med.id === "mmf-tbi-flu-cy-cord")
        ? getCordMmfOrderDisplay(getCordMmfDoseMg(calc.tbw))
        : {}),
      ...(isCordMelphalan && !solventDose
        ? { solvent: undefined, detail: med.detail.replace(" <Mix>", "") }
        : {}),
      note: solventDose?.note ?? med.note,
      timeNote: isCyclophosphamide
        ? cyclophosphamideTimeNote(med.name, line)
        : med.timeNote,
      doseText,
      solventDoseText: solventDose?.text,
      solventDoseCalculated: solventDose?.calculated,
      holdMainOrder:
        med.holdMainOrder ||
        (med.id === "fluorometholone-bueam" && day > -5),
      rateNote,
      defaultTimes,
    }
  })


  // CK/LD 원문 행에 연결된 모니터링 오더가 있는 날에만 검체 오더를 생성한다.
  const hasCkLdMonitoring = sourceLines.some((line) =>
    /\bCK\s*\/\s*LD\s+level\b/i.test(lineText(line)) &&
    rawMeds.some((med) => med.id === line.id),
  )
  if (hasCkLdMonitoring) {
    meds.push(
      { id: "specimen-ck", name: "CK (CPK)(검사24시간가능)", detail: "[Serum]", scheduleKind: "fixed", defaultTimes: ["출력"] },
      { id: "specimen-ld", name: "LD (LDH)(검사24시간가능)", detail: "[Serum]", scheduleKind: "fixed", defaultTimes: ["출력"] },
    )
  }

  if (regimenId === "fc" && day === -1) {
    meds.push(...getActemraPreparationOrders(calc.tbw))
  }

  if (isAlloRegimen(regimenId) && day === getFirstConditioningDay(regimenId)) {
    meds.push({
      id: "allo-conditioning-transfusion-note",
      name: "Donor=( )+, Recipient=( )+ -> RBC=( )+, PLT=( )+",
      detail: "",
      additional: true,
      scheduleKind: "fixed",
      defaultTimes: [],
    })
  }

  // 라인별 오더 그룹
  const byIndex = new Map<number, OrderMedWithMeta[]>()
  const unmatched: OrderMedWithMeta[] = []
  const transplantMed = day === 0
    ? meds.find((med) => /^stemcell-(auto|allo)(?:-|$)/.test(med.id))
    : undefined
  for (const med of meds) {
    const isTransplantCompanion =
      med.id.startsWith("stemcell-infusion-amount-") ||
      med.id === "stemcell-water-irrigation-allo-d0"
    const idx = anchorIndex(
      isTransplantCompanion && transplantMed ? transplantMed.id : med.id,
      sourceLines,
    )
    if (idx < 0) {
      unmatched.push(med)
      continue
    }
    const arr = byIndex.get(idx) ?? []
    arr.push(med)
    byIndex.set(idx, arr)
  }

  const rows: OrderWindowRow[] = []
  lines.forEach((line, i) => {
    rows.push({ kind: "regimen", key: `l${i}`, line })
    if ((line.kind ?? "normal") === "spacer") return
    for (const med of byIndex.get(i) ?? []) {
      rows.push({ kind: "med", key: `m${i}-${med.id}`, med })
    }
  })
  for (const med of unmatched) {
    rows.push({ kind: "med", key: `mx-${med.id}`, med })
  }

  return { rows, meds, isFirstDay, hasChemo, firstChemoDay }
}

function getActemraPreparationOrders(weightKg: number): OrderMedWithMeta[] {
  if (!Number.isFinite(weightKg) || weightKg < 30) return []

  const doseMg = Math.min(weightKg * 8, 800)
  const targetMg = Math.floor(doseMg / 10) * 10
  const strengths = [400, 200, 80] as const
  type VialCombination = { counts: number[]; totalMg: number; vialCount: number }
  let preferred: VialCombination | undefined

  for (let large = 0; large <= 3; large += 1) {
    for (let medium = 0; medium <= 3 - large; medium += 1) {
      for (let small = 0; small <= 3 - large - medium; small += 1) {
        const vialCount = large + medium + small
        const totalMg = large * strengths[0] + medium * strengths[1] + small * strengths[2]
        // 세 바이알은 필요한 용량에 정확히 맞는 경우에만 허용한다.
        if (totalMg < targetMg || (vialCount > 2 && totalMg !== targetMg)) continue
        if (!preferred || totalMg < preferred.totalMg ||
          (totalMg === preferred.totalMg && vialCount < preferred.vialCount)) {
          preferred = { counts: [large, medium, small], totalMg, vialCount }
        }
      }
    }
  }

  if (!preferred) return []
  const { counts } = preferred
  const note = `8mg/kg = ${doseMg}mg`
  return strengths
    .map((strength, index) => ({ strength, count: counts[index]! }))
    .filter(({ count }) => count > 0)
    .map(({ strength, count }, index) => ({
      id: `actemra-${strength}mg-fc`,
      name: `Actemra ${strength}mg/${strength / 20}ml inj(Tocilizumab)`,
      detail: `${count} vial [IV] x1`,
      note: index === 0 ? note : undefined,
      scheduleKind: "fixed",
      defaultTimes: [],
    }))
}

/* ------------------------------------------------------------------ *
 * PRN order (모든 일자 공통)
 * ------------------------------------------------------------------ */

export interface PrnOrder {
  id: string
  name: string
  detail: string
  badge: "PRN" | "TIT" | "SUP"
}

export const PRN_ORDERS: PrnOrder[] = [
  { id: "lasix", name: "Lasix inj 20mg (Furosemide)", detail: "20 mg [IV] prn", badge: "PRN" },
  {
    id: "chlorph-prn",
    name: "Chlorpheniramine maleate 4mg/2mg inj유한",
    detail: "4 mg [IVS] prn",
    badge: "PRN",
  },
  { id: "ns100", name: "0.9% NS 100ml", detail: "1 bag [IV] prn", badge: "SUP" },
  { id: "ns50", name: "0.9% NS 50ml", detail: "1 bag [IV] prn", badge: "SUP" },
  { id: "d5w50", name: "5% Dextrose 50mL", detail: "1 bag [IV] prn", badge: "SUP" },
  { id: "d5w20", name: "5% Dextrose 20cc amp", detail: "1 amp [IV] prn", badge: "SUP" },
]
