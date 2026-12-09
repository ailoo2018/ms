import {getElClient, getProductCollectionsIndexName} from "../connections/el.js";


const EntityType = Object.freeze({
  Unknown: 0,
  Brand: 1,
  Model: 2,
  Product: 3,
  Tag: 4,
  Category: 5,
  Color: 6,
  Size: 7,
  DaysAgo: 8,
  MinDiscount: 9,
  MinPrice: 10,
  MaxPrice: 11,
  AvailableForInternet: 12
});

// Entity rules can be exclusions ("no en categoría X"): products matching any of them are left out.
const ExcludableFields = {
  [EntityType.Brand]: "brand.id",
  [EntityType.Category]: "categories.id",
  [EntityType.Model]: "model.id",
  [EntityType.Product]: "id",
  [EntityType.Tag]: "tags.id",
}

function includedRules(c: any, type: number) {
  return (c.rules || []).filter(r => r.type === type && !r.exclude)
}

// must_not clauses for the exclusion rules of the collection (categories.id holds every ancestor,
// so excluding a parent category also excludes its subcategories)
export function buildExclusions(c: any) {
  const mustNot = []
  Object.keys(ExcludableFields).forEach(t => {
    const ids = (c.rules || [])
      .filter(r => r.type === parseInt(t) && r.exclude && r.id > 0)
      .map(r => r.id)
    if (ids.length > 0)
      mustNot.push({terms: {[ExcludableFields[t]]: [...new Set(ids)]}})
  })
  return mustNot
}

// minPrice range for the MinPrice / MaxPrice rules (inclusive), null when the collection has none
export function buildPriceRange(c: any) {
  const from = (c.rules || []).find(r => r.type === EntityType.MinPrice)
  const to = (c.rules || []).find(r => r.type === EntityType.MaxPrice)
  const range: any = {}
  if (from && from.numericValue > 0)
    range.gte = from.numericValue
  if (to && to.numericValue > 0)
    range.lte = to.numericValue
  return Object.keys(range).length > 0 ? {range: {minPrice: range}} : null
}

async function fetchCollection(collectionId, domainId) {

  const response = await getElClient().get({
    index: getProductCollectionsIndexName(domainId),
    id: collectionId,
  });
  return {...response._source, id: response._id}
}

export async function buildQueryByCollectionId(criteria : any,  domainId: number) {
  const c = await fetchCollection(criteria.collectionId, domainId)
  if(c.name.toLowerCase() === "novedades"){
    c.createdDaysAgo = 45;
  }

  if(criteria.brands.length > 0){
    if(!c.brands)
      c.brands = []

    criteria.brands.forEach(b => c.brands.push({ id: b }))
  }

  let query = {
    bool: {
      should: []
    }
  }


  let must = []

  must.push({
        term: {
          domainId: domainId,
        },
      },
      {
        "range": {
          "orderWeight": {
            "gte": -1
          }
        }
      }
  )


  if (criteria.sizes && criteria.sizes.length > 0) {
    must.push({
      terms: {
        "availableSizes.name.keyword": criteria.sizes,
      }
    })
  }
  if (criteria.colors && criteria.colors.length > 0) {
    must.push({
      "nested": {
        "path": "images",
        "query": {
          "terms": {
            "images.colorTagsIds": criteria.colors
          }
        }
      }
    })
  }
  if (criteria.models && criteria.models.length > 0) {
    must.push({
      terms: {
        "model.id": criteria.models,
      }
    })
  }

  /*{    range: {      quantityInStock: {gt: 0}    }  }*/

  // c.brands is the stored copy of the brand inclusions (+ brands from the request)
  const excludedBrands = (c.rules || []).filter(r => r.type === EntityType.Brand && r.exclude).map(r => r.id)
  const brandIds = (c.brands || []).map(b => b.id).filter(id => !excludedBrands.includes(id))
  if (brandIds.length > 0) {
    must.push({
      terms: {
        "brand.id": brandIds,
      }
    })
  }

  // categories of the collection itself
  const catIds = (c.categories || []).map(cat => cat.id)
  if(catIds.length > 0) {
    must.push({
      terms: {
        "categories.id": catIds,
      }
    })
  }

  // category filter of the list (facet or category tab): narrows the collection
  if (criteria.categories && criteria.categories.length > 0) {
    must.push({
      terms: {
        "categories.id": criteria.categories,
      }
    })
  }

  if (c.rules) {

    const catRules = includedRules(c, EntityType.Category)
    if (catRules.length > 0) {
      must.push({
        terms: {
          "categories.id": catRules.map(r => r.id),
        }
      })
    }

    const prodRules = includedRules(c, EntityType.Product)
    if (prodRules.length > 0) {
      must.push({
        terms: {
          "id": prodRules.map(r => r.id),
        }
      })
    }

    const modelRules = includedRules(c, EntityType.Model)
    if (modelRules.length > 0) {
      must.push({
        terms: {
          "model.id": modelRules.map(r => r.id),
        }
      })
    }

    const priceRange = buildPriceRange(c)
    if (priceRange)
      must.push(priceRange)

    let tagIds = []
    if(criteria.tags.length > 0)
      tagIds = [...criteria.tags]

    includedRules(c, EntityType.Tag).forEach(r2 => { tagIds.push(r2.id) })

    if(tagIds.length > 0) {
      must.push({
        terms: {
          "tags.id": tagIds,
        }
      })
    }

    if(c.createdDaysAgo > 0){
      c.rules.push({ type: EntityType.DaysAgo, numericValue: c.createdDaysAgo })
    }

    const crDateRule = c.rules.find(r => r.type === EntityType.DaysAgo)
    if (crDateRule) {
      must.push({
        range: {
          createDate: {
            gte: `now-${crDateRule.numericValue}d/d`,
          }
        }
      })
    }


    const dctRule = c.rules.find(r => r.type === EntityType.MinDiscount)
    if (dctRule) {
      must.push({
        range: {
          discountPercent: {
            gte: dctRule.numericValue,
          }
        }
      })
    }
  }

//  const r = c.rules.find(r => r.type === EntityType.AvailableForInternet)
//  if (true || (r && r.numericValue === 1)) {
    must.push({
      range: {
        minPrice: {gt: 0}
      }
    })
    must.push({
      range: {
        universalQuantity: {gt: 0}
      }
    })
    must.push({
      term: {
        isAvailableForInternet: true
      }
    })
    must.push({
      term: {
        directCategoryisAvailableForInternet: true
      }
    })
 // }



  if (must.length > 0) {
    const mustNot = buildExclusions(c)
    query.bool.should.push(mustNot.length > 0 ? {bool: {must: must, must_not: mustNot}} : {bool: {must: must}});

  }

  let sort : any;

  sort = [];

  if(c.orderBy && c.orderBy.length > 0) {
    const orderBy = c.orderBy[0]

    const ob = {}

    let field = orderBy.field

    if(field.startsWith("name"))
      field = "fullName.keyword"
    else if(field.startsWith("bestsellers"))
      field = "unitsSold"
    else if(field.startsWith("newest")) {
      field = "createDate"
      orderBy.isAscending = false
    }

    if(orderBy.field.includes(":asc")){
      orderBy.isAscending = true
    }

    ob[field] = {
      "order": orderBy.isAscending ? "asc": "desc",
    }
    sort = ob

  }else if(c.sort && c.sort.length > 0) {
    if (c.sort === "bestsellers") {
      sort.push({
        "unitsSold": {"order": "desc"}
      })
    }
  }else {
    sort = [{"brand.name.keyword": "asc"}, {"name.keyword": "asc"}]
  }


  return {query, limit:  10, sort, collection: c};
}

// module.exports = {buildQueryByCollectionId}