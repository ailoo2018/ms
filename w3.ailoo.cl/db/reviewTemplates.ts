import {pool} from "../connections/mysql.js";

/**
 * Review templates: product-specific review questions ("dimensions").
 * Tables created by MotoMundi.Admin\sql\review_templates.sql; the admin side (GWT + MotoMundi.Admin
 * ReviewTemplateService.cs) manages them. This file is the website side: which form applies to a product,
 * validation of the answers and saving them with the review.
 * Keep the resolver rules in step with ReviewTemplateService.PickScope.
 */

export const DIMENSION_TYPES = ['Rating', 'Range', 'Select', 'Text', 'Number'] as const
export const PROFILE_TYPES = ['Select', 'Text', 'Number'] as const

const LEVEL_DEFAULT = 0, LEVEL_BRAND = 1, LEVEL_CATEGORY = 2, LEVEL_BRAND_CATEGORY = 3, LEVEL_PRODUCT = 4

export class ReviewAnswerError extends Error {
}

type ScopeRow = {
  Id: number, TemplateId: number, CategoryId: number | null, BrandId: number | null,
  ProductId: number | null, Priority: number
}

const levelOf = (s: ScopeRow) => {
  if (s.ProductId) return LEVEL_PRODUCT
  if (s.BrandId && s.CategoryId) return LEVEL_BRAND_CATEGORY
  if (s.CategoryId) return LEVEL_CATEGORY
  if (s.BrandId) return LEVEL_BRAND
  return LEVEL_DEFAULT
}

/**
 * Most specific scope wins: product > brand+category > category > brand > default (all null).
 * Ties: category closest to the product, then highest Priority, then lowest Id.
 */
export const pickScope = (scopes: ScopeRow[], productId: number, brandId: number,
                          categoryDistance: Map<number, number>): ScopeRow | null => {
  let best: ScopeRow | null = null
  let bestLevel = -1, bestDistance = 0

  for (const s of scopes) {
    let distance = 0
    if (s.ProductId) {
      if (s.ProductId !== productId) continue
    } else {
      if (s.BrandId && s.BrandId !== brandId) continue
      if (s.CategoryId) {
        if (!categoryDistance.has(s.CategoryId)) continue
        distance = categoryDistance.get(s.CategoryId)!
      }
    }

    const level = levelOf(s)
    const better = !best
      || level > bestLevel
      || (level === bestLevel && distance < bestDistance)
      || (level === bestLevel && distance === bestDistance && s.Priority > best.Priority)
      || (level === bestLevel && distance === bestDistance && s.Priority === best.Priority && s.Id < best.Id)

    if (better) {
      best = s
      bestLevel = level
      bestDistance = distance
    }
  }

  return best
}

const query = async (sql: string, params: any[] = []): Promise<any[]> => {
  const [rows] = await pool.query(sql, params)
  return rows as any[]
}

/** Product's categories (0) and their ancestors (1, 2, ...) through ProductCategoryRollup. */
const categoryDistances = async (productId: number) => {
  const dist = new Map<number, number>()
  let level: number[] = (await query(
    'select ProductCategoryId as Id from ProductCategoryClassification where ProductId = ?', [productId]))
    .map(r => r.Id)

  for (let depth = 0; level.length > 0 && depth < 20; depth++) {
    const next = [...new Set(level)].filter(id => !dist.has(id))
    next.forEach(id => dist.set(id, depth))
    if (next.length === 0) break

    level = (await query('select ParentId as Id from ProductCategoryRollup where ChildId in (?)', [next]))
      .map(r => r.Id)
  }

  return dist
}

/** The template that applies to a product (only active templates), or null. */
export const resolveTemplateId = async (productId: number, domainId: number): Promise<number | null> => {
  const products = await query('select coalesce(BrandId, 0) as BrandId from Product where Id = ? and DomainId = ?',
    [productId, domainId])
  if (products.length === 0) return null

  const scopes: ScopeRow[] = await query(
    `select s.Id, s.TemplateId, s.CategoryId, s.BrandId, s.ProductId, s.Priority
       from ReviewTemplateScope s join ReviewTemplate t on t.Id = s.TemplateId
      where s.DomainId = ? and t.Active = 1 and (s.ProductId is null or s.ProductId = ?)`,
    [domainId, productId])
  if (scopes.length === 0) return null

  const best = pickScope(scopes, productId, products[0].BrandId, await categoryDistances(productId))

  return best ? best.TemplateId : null
}

export type FormDimension = {
  id: number, name: string, type: number, typeName: string, minLabel: string | null, maxLabel: string | null,
  minValue: number, maxValue: number, isRequired: boolean,
  options: { id: number, label: string, value: string | null }[]
}

export type FormProfileAttribute = {
  id: number, name: string, type: number, typeName: string,
  options: { id: number, label: string }[],
  /** the reviewer's current value, shared by all of their reviews */
  value: { optionId: number | null, textValue: string | null } | null
}

export type ReviewForm = {
  productId: number, templateId: number, templateName: string | null,
  dimensions: FormDimension[], profileAttributes: FormProfileAttribute[]
}

/** The questions to ask when reviewing the product. templateId 0 = none (classic review only). */
export const findReviewForm = async (productId: number, domainId: number, partyId = 0): Promise<ReviewForm> => {
  const empty: ReviewForm = {productId, templateId: 0, templateName: null, dimensions: [], profileAttributes: []}

  const templateId = await resolveTemplateId(productId, domainId)
  if (!templateId) return empty

  const templates = await query('select Id, Name from ReviewTemplate where Id = ? and DomainId = ?', [templateId, domainId])
  if (templates.length === 0) return empty

  const dims = await query(
    `select d.Id, d.Name, d.Type, d.MinLabel, d.MaxLabel, d.MinValue, d.MaxValue, td.IsRequired
       from ReviewTemplateDimension td join ReviewDimension d on d.Id = td.DimensionId
      where td.TemplateId = ? and d.DomainId = ?
      order by td.OrderWeight, td.Id`, [templateId, domainId])

  const dimOptions = dims.length === 0 ? [] : await query(
    `select Id, DimensionId, Label, Value from ReviewDimensionOption
      where DimensionId in (?) order by OrderWeight, Id`, [dims.map(d => d.Id)])

  const attrs = await query(
    `select a.Id, a.Name, a.Type
       from ReviewTemplateProfileAttribute ta join ProfileAttribute a on a.Id = ta.AttributeId
      where ta.TemplateId = ? and a.DomainId = ? and a.Active = 1
      order by ta.OrderWeight, ta.Id`, [templateId, domainId])

  const attrOptions = attrs.length === 0 ? [] : await query(
    `select Id, AttributeId, Label from ProfileAttributeOption
      where AttributeId in (?) order by OrderWeight, Id`, [attrs.map(a => a.Id)])

  const values = attrs.length === 0 || !partyId ? [] : await query(
    `select AttributeId, OptionId, TextValue from ContactProfileValue
      where PartyId = ? and AttributeId in (?)`, [partyId, attrs.map(a => a.Id)])

  return {
    productId,
    templateId,
    templateName: templates[0].Name,
    dimensions: dims.map(d => ({
      id: d.Id,
      name: d.Name,
      type: d.Type,
      typeName: DIMENSION_TYPES[d.Type] || 'Rating',
      minLabel: d.MinLabel,
      maxLabel: d.MaxLabel,
      minValue: d.MinValue,
      maxValue: d.MaxValue,
      isRequired: !!d.IsRequired,
      options: dimOptions.filter(o => o.DimensionId === d.Id).map(o => ({id: o.Id, label: o.Label, value: o.Value})),
    })),
    profileAttributes: attrs.map(a => {
      const v = values.find(x => x.AttributeId === a.Id)
      return {
        id: a.Id,
        name: a.Name,
        type: a.Type,
        typeName: PROFILE_TYPES[a.Type] || 'Select',
        options: attrOptions.filter(o => o.AttributeId === a.Id).map(o => ({id: o.Id, label: o.Label})),
        value: v ? {optionId: v.OptionId, textValue: v.TextValue} : null,
      }
    }),
  }
}

export type AnswerInput = { dimensionId: any, optionId?: any, ratingValue?: any, textValue?: any }
export type ProfileInput = { attributeId: any, optionId?: any, textValue?: any }

type CleanAnswer = { dimensionId: number, optionId: number | null, ratingValue: number | null, textValue: string | null }
type CleanProfile = { attributeId: number, optionId: number | null, textValue: string | null }

/** Parses a json form field that may be missing, a string or already an array. */
export const parseJsonList = (value: any): any[] => {
  if (!value) return []
  if (Array.isArray(value)) return value
  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    throw new ReviewAnswerError('Las respuestas de la reseña no son válidas.')
  }
}

const toInt = (v: any): number | null => {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? Math.round(n) : null
}

/**
 * Checks the answers against the form (unknown question, out of range, unknown option, missing required).
 * Throws ReviewAnswerError with a message for the customer. Unanswered optional questions are dropped.
 */
export const validateAnswers = (form: ReviewForm, answers: AnswerInput[], profile: ProfileInput[]) => {
  const clean: CleanAnswer[] = []
  const seen = new Set<number>()

  for (const a of answers || []) {
    const dimensionId = toInt(a?.dimensionId)
    const dim = form.dimensions.find(d => d.id === dimensionId)
    if (!dim) throw new ReviewAnswerError('Una de las preguntas ya no aplica a este producto. Recarga la página.')
    if (seen.has(dim.id)) continue
    seen.add(dim.id)

    if (dim.typeName === 'Select') {
      const optionId = toInt(a.optionId)
      if (!optionId) continue
      if (!dim.options.some(o => o.id === optionId))
        throw new ReviewAnswerError(`Elige una opción válida en "${dim.name}".`)
      clean.push({dimensionId: dim.id, optionId, ratingValue: null, textValue: null})
    } else if (dim.typeName === 'Text') {
      const text = (a.textValue || '').toString().trim()
      if (!text) continue
      clean.push({dimensionId: dim.id, optionId: null, ratingValue: null, textValue: text.substring(0, 1000)})
    } else {
      const value = toInt(a.ratingValue)
      if (value === null) continue
      if (value < dim.minValue || value > dim.maxValue)
        throw new ReviewAnswerError(`"${dim.name}" debe estar entre ${dim.minValue} y ${dim.maxValue}.`)
      clean.push({dimensionId: dim.id, optionId: null, ratingValue: value, textValue: null})
    }
  }

  const missing = form.dimensions.filter(d => d.isRequired && !clean.some(c => c.dimensionId === d.id))
  if (missing.length > 0)
    throw new ReviewAnswerError(`Por favor responde: ${missing.map(d => d.name).join(', ')}.`)

  const cleanProfile: CleanProfile[] = []
  for (const p of profile || []) {
    const attributeId = toInt(p?.attributeId)
    const attr = form.profileAttributes.find(x => x.id === attributeId)
    if (!attr) continue // the template no longer asks it: ignore

    if (attr.typeName === 'Select') {
      const optionId = toInt(p.optionId)
      if (optionId && !attr.options.some(o => o.id === optionId))
        throw new ReviewAnswerError(`Elige una opción válida en "${attr.name}".`)
      cleanProfile.push({attributeId: attr.id, optionId: optionId || null, textValue: null})
    } else {
      const text = (p.textValue ?? '').toString().trim().substring(0, 500)
      if (attr.typeName === 'Number' && text && !Number.isFinite(Number(text.replace(',', '.'))))
        throw new ReviewAnswerError(`"${attr.name}" debe ser un número.`)
      cleanProfile.push({attributeId: attr.id, optionId: null, textValue: text || null})
    }
  }

  return {answers: clean, profile: cleanProfile}
}

/**
 * Stores the template answers of a just created review, the template it was answered with and the
 * reviewer's profile values (one row per contact and attribute; an empty value clears it). One transaction.
 */
export const saveReviewAnswers = async (reviewId: number, templateId: number,
                                        answers: CleanAnswer[], profile: CleanProfile[], partyId: number) => {
  const connection = await pool.getConnection()

  try {
    await connection.beginTransaction()

    await connection.query('update Review set TemplateId = ? where Id = ?', [templateId, reviewId])
    await connection.query('delete from ReviewAnswer where ReviewId = ?', [reviewId])

    if (answers.length > 0)
      await connection.query(
        'insert into ReviewAnswer (ReviewId, DimensionId, OptionId, RatingValue, TextValue) values ?',
        [answers.map(a => [reviewId, a.dimensionId, a.optionId, a.ratingValue, a.textValue])])

    if (partyId > 0) {
      for (const p of profile) {
        if (!p.optionId && !p.textValue) {
          await connection.query('delete from ContactProfileValue where PartyId = ? and AttributeId = ?',
            [partyId, p.attributeId])
        } else {
          await connection.query(
            `insert into ContactProfileValue (PartyId, AttributeId, OptionId, TextValue, ModifiedDate)
             values (?, ?, ?, ?, now())
             on duplicate key update OptionId = values(OptionId), TextValue = values(TextValue), ModifiedDate = now()`,
            [partyId, p.attributeId, p.optionId, p.textValue])
        }
      }
    }

    await connection.commit()
  } catch (e) {
    await connection.rollback()
    throw e
  } finally {
    connection.release()
  }
}

// ------------------------------------------------------------------ averages shown on the product page

export type DimensionAverage = {
  id: number, name: string, type: number, typeName: string,
  minLabel: string | null, maxLabel: string | null, minValue: number, maxValue: number,
  /** Rating / Range / Number: average of RatingValue, rounded to 2 decimals */
  average: number | null,
  /** reviews that answered this question */
  count: number,
  /** Select: share of each option, most chosen first */
  options: { id: number, label: string, count: number, percent: number }[]
}

/**
 * Average answers of approved reviews of the product (or of any product of its model, like the star stats).
 * Text questions are left out. Questions follow the order of the product's current template; questions
 * answered under an older template come after them, by name.
 */
export const findDimensionAverages = async (productId: number, modelId: number, domainId: number)
  : Promise<{ productId: number, totalReviews: number, dimensions: DimensionAverage[] }> => {
  const reviewFilter = `r.DomainId = ? and r.State = 2
      and r.ProductId in (select Id from Product where Id = ? or (? > 0 and ModelId = ?))`
  const reviewParams = [domainId, productId, modelId, modelId]

  const numeric = await query(
    `select a.DimensionId, avg(a.RatingValue) as Average, count(distinct a.ReviewId) as Cnt
       from ReviewAnswer a join Review r on r.Id = a.ReviewId
      where ${reviewFilter} and a.RatingValue is not null
      group by a.DimensionId`, reviewParams)

  const optionCounts = await query(
    `select a.DimensionId, a.OptionId, count(distinct a.ReviewId) as Cnt
       from ReviewAnswer a join Review r on r.Id = a.ReviewId
      where ${reviewFilter} and a.OptionId is not null
      group by a.DimensionId, a.OptionId`, reviewParams)

  const totals = await query(
    `select count(distinct a.ReviewId) as Cnt
       from ReviewAnswer a join Review r on r.Id = a.ReviewId
      where ${reviewFilter}`, reviewParams)

  const ids = [...new Set([...numeric.map(r => r.DimensionId), ...optionCounts.map(r => r.DimensionId)])]
  const empty = {productId, totalReviews: 0, dimensions: []}
  if (ids.length === 0) return empty

  const dims = await query(
    `select Id, Name, Type, MinLabel, MaxLabel, MinValue, \`MaxValue\`
       from ReviewDimension where Id in (?) and DomainId = ? and Active = 1 and Type <> 3`, [ids, domainId])
  if (dims.length === 0) return empty

  const options = await query(
    `select Id, DimensionId, Label from ReviewDimensionOption where DimensionId in (?) order by OrderWeight, Id`,
    [dims.map(d => d.Id)])

  // order of the product's current template first
  const order = new Map<number, number>()
  const templateId = await resolveTemplateId(productId, domainId)
  if (templateId) {
    const rows = await query('select DimensionId from ReviewTemplateDimension where TemplateId = ? order by OrderWeight, Id',
      [templateId])
    rows.forEach((r, i) => order.set(r.DimensionId, i))
  }

  const result: DimensionAverage[] = []
  for (const d of dims) {
    const n = numeric.find(r => r.DimensionId === d.Id)
    const counted = optionCounts.filter(r => r.DimensionId === d.Id)
    const answered = d.Type === 2 ? counted.reduce((sum, r) => sum + Number(r.Cnt), 0) : Number(n?.Cnt || 0)
    if (answered === 0) continue

    result.push({
      id: d.Id,
      name: d.Name,
      type: d.Type,
      typeName: DIMENSION_TYPES[d.Type] || 'Rating',
      minLabel: d.MinLabel,
      maxLabel: d.MaxLabel,
      minValue: d.MinValue,
      maxValue: d.MaxValue,
      average: d.Type === 2 || n?.Average == null ? null : Math.round(Number(n.Average) * 100) / 100,
      count: answered,
      options: d.Type !== 2 ? [] : options
        .filter(o => o.DimensionId === d.Id)
        .map(o => {
          const c = Number(counted.find(r => r.OptionId === o.Id)?.Cnt || 0)
          return {id: o.Id, label: o.Label, count: c, percent: Math.round(c * 100 / answered)}
        })
        .sort((a, b) => b.count - a.count),
    })
  }

  result.sort((a, b) => {
    const oa = order.has(a.id) ? order.get(a.id)! : 1e6
    const ob = order.has(b.id) ? order.get(b.id)! : 1e6
    return oa !== ob ? oa - ob : a.name.localeCompare(b.name)
  })

  return {productId, totalReviews: Number(totals[0]?.Cnt || 0), dimensions: result}
}

// ------------------------------------------------------------------ answers shown in the customer's account

export type ReviewAnswerView = {
  dimensionId: number, name: string, type: number, typeName: string,
  minLabel: string | null, maxLabel: string | null, minValue: number, maxValue: number,
  optionLabel: string | null, ratingValue: number | null, textValue: string | null
}

/** Answers of several reviews, keyed by review id, in the order of the template each review was written with. */
export const findAnswersByReviews = async (reviewIds: number[], domainId: number)
  : Promise<Map<number, ReviewAnswerView[]>> => {
  const result = new Map<number, ReviewAnswerView[]>()
  const ids = [...new Set(reviewIds.filter(id => id > 0))]
  if (ids.length === 0) return result

  const rows = await query(
    `select a.ReviewId, a.DimensionId, d.Name, d.Type, d.MinLabel, d.MaxLabel, d.MinValue, d.\`MaxValue\`,
            o.Label as OptionLabel, a.RatingValue, a.TextValue, coalesce(td.OrderWeight, 9999) as Ord
       from ReviewAnswer a
       join Review r on r.Id = a.ReviewId
       join ReviewDimension d on d.Id = a.DimensionId
       left join ReviewDimensionOption o on o.Id = a.OptionId
       left join ReviewTemplateDimension td on td.TemplateId = r.TemplateId and td.DimensionId = a.DimensionId
      where a.ReviewId in (?) and d.DomainId = ?
      order by a.ReviewId, Ord, d.Name`, [ids, domainId])

  for (const r of rows) {
    if (!result.has(r.ReviewId)) result.set(r.ReviewId, [])
    result.get(r.ReviewId)!.push({
      dimensionId: r.DimensionId,
      name: r.Name,
      type: r.Type,
      typeName: DIMENSION_TYPES[r.Type] || 'Rating',
      minLabel: r.MinLabel,
      maxLabel: r.MaxLabel,
      minValue: r.MinValue,
      maxValue: r.MaxValue,
      optionLabel: r.OptionLabel,
      ratingValue: r.RatingValue,
      textValue: r.TextValue,
    })
  }

  return result
}
