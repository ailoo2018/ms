import {getElClient, getIndexName} from "../connections/el.js";
import {buildQueryByCollectionId} from "./collections.js";
import ProductImageHelper from "@ailoo/shared-libs/helpers/ProductImageHelper";
import logger from "@ailoo/shared-libs/logger";
import {getLink} from "../helpers/product-helper.js";
import categoryTreeService from "../services/categoryTreeService.js";

const aggs = {
    "brands_count": {
        "aggs": {
            "thits": {
                "top_hits": {
                    "size": 1,
                    "_source": {
                        "includes": [
                            "brand.logo",
                            "brand.name",
                            "brand.id"
                        ]
                    }
                }
            }
        },
        "terms": {
            "field": "brand.id",
            "order": [
                {
                    "_key": "asc"
                }
            ],
            "size": 100
        }
    },
    "categories_count": {
        "nested": {
            "path": "parentCategories"
        },
        "aggs": {
            "categories_count": {
                "terms": {
                    "field": "parentCategories.id",
                    "size": 200
                },
                "aggs": {
                    "categories_metadata": {
                        "top_hits": {
                            "size": 1,
                            "_source": {
                                "includes": [
                                    "parentCategories.name"
                                ]
                            }
                        }
                    }
                }
            }
        }
    },
    "tags_count": {
        "terms": {
            "field": "tags.filter.keyword",
            "size": 200
        }
    },
    "sizes_count": {
        "terms": {
            "field": "availableSizes.key.keyword",
            "size": 200
        }
    },
    "tirespec_count": {
        "terms": {
            "field": "tireSpecs.tireSpec.keyword",
            "order": [
                {
                    "_key": "asc"
                }
            ],
            "size": 200
        }
    },
    "motorcycle_count": {
        "aggs": {
            "motorcycle_count": {
                "terms": {
                    "field": "motorcycles.motorcycle.keyword",
                    "order": [
                        {
                            "_key": "asc"
                        }
                    ],
                    "size": 200
                }
            }
        },
        "nested": {
            "path": "motorcycles"
        }
    },
    "models_count": {
        "aggs": {
            "thits": {
                "top_hits": {
                    "size": 1,
                    "_source": {
                        "includes": [
                            "model",
                            "brand.id",
                            "brand.name"
                        ]
                    }
                }
            }
        },
        "terms": {
            "field": "model.name.keyword",
            "order": [
                {
                    "_key": "asc"
                }
            ],
            "size": 100
        }
    },
    "colors_count": {
        "aggs": {
            "colors_count": {
                "terms": {
                    "field": "images.colorTagsIds",
                    "size": 50
                }
            }
        },
        "nested": {
            "path": "images"
        }
    },
    "isnew_stats": {
        "stats": {
            "field": "isNew"
        }
    },
    "price_stats": {
        "stats": {
            "field": "maxPrice"
        }
    },
    "hasdiscounts_stats": {
        "stats": {
            "field": "hasDiscount"
        }
    }
};

const ignore =
    [
        "a", "para", "como", "de", "con", "por", "hasta", "y"
    ]

function normalizeToken2(keyStr) {

    if (keyStr == null)
        return "";
    keyStr = keyStr.toLowerCase();
    keyStr = keyStr
        .replace("á", "a")
        .replace("é", "e")
        .replace("í", "i")
        .replace("ó", "o")
        .replace("ú", "u")
        .replace("ñ", "n")
        .replace(",", " ")
        .replace(".", "")
        .replace(",", " ")
        .replace("-", "")
    return keyStr.trim();

}


export const TIRE_CATEGORY_ID = 10;

/**
 * Parses a tire spec filter in the legacy format "w{width}a{aspectRatio}r{rimSize}".
 * Any part may be empty (e.g. "w120ar", "w120a70r") and the rim may be "*".
 * Returns null when the value is not a valid spec or has no part set.
 */
export function parseTireSpec(value) {
    if (value == null) return null;
    if (typeof value === "object") {
        value = `w${value.width ?? ""}a${value.aspectRatio ?? ""}r${value.rimSize ?? ""}`;
    }
    const m = String(value).trim().toLowerCase().match(/^w(\d*)a(\d*)r(\d*|\*)$/);
    if (!m) return null;
    const spec = {
        width: m[1] ? parseInt(m[1]) : null,
        aspectRatio: m[2] ? parseInt(m[2]) : null,
        rimSize: m[3] && m[3] !== "*" ? parseInt(m[3]) : null,
    };
    if (spec.width == null && spec.aspectRatio == null && spec.rimSize == null) return null;
    return spec;
}

function buildTireSpecQuery(spec) {
    // tireSpecs is an object array (not nested), so width/aspectRatio/rimSize are
    // flattened per product; match the combined tireSpec keyword instead, as the
    // legacy "tireSpec:w{w}a{a}r{r}" query did.
    const part = v => (v == null ? "[0-9]+" : String(v));
    return {
        regexp: {
            "tireSpecs.tireSpec.keyword": {
                value: `w${part(spec.width)}a${part(spec.aspectRatio)}r${part(spec.rimSize)}`,
            },
        },
    };
}

export function buildQueryByCriteria(criteria, domainId) {
    let query: any;
    query = {
        bool: {
            must: [
                {term: {domainId: domainId}},
                {term: {isAvailableForInternet: true}},
                {range: {minPrice: {gt: 0}}},
                {range: {universalQuantity: {gt: 0}}},
                {
                    "range": {
                        "orderWeight": {
                            "gte": -10000
                        }
                    }
                }
            ]
        }
    }
    if (criteria.sword && criteria.sword.length > 0) {
        let sword = criteria.sword;

        sword = normalizeToken2(sword.trim());
        const words = sword.split(' ');
        for (let i = 0; i < words.length; i++) {
            const theWord = words[i].trim()
            if (ignore.some(i => i === theWord))
                continue;

            if (words[i].trim().length > 0 && !words[i].endsWith("*") && !words[i].endsWith("\"")) {
                words[i] = "sword:'" + words[i] + "' OR sword:" + theWord + "*";
            }
            words[i] = "(" + words[i] + ")";
        }

        let s = words.join(" AND ")
        if (!s.endsWith("\"") && !s.endsWith("*") && !s.endsWith(")"))
            s += "*";


        query.bool.must.push({
            "query_string": {
                "query": s,

            }
        })


    }

    if (criteria.categories && criteria.categories.length > 0) {
        query.bool.must.push({
            terms: {
                "categories.id": criteria.categories,
            }
        })
    }
    if (criteria.brands && criteria.brands.length > 0) {
        query.bool.must.push({
            terms: {
                "brand.id": criteria.brands,
            }
        })
    }
    if (criteria.models && criteria.models.length > 0) {
        query.bool.must.push({
            terms: {
                "model.id": criteria.models,
            }
        })
    }
    if (criteria.tags && criteria.tags.length > 0) {
        query.bool.must.push({
            terms: {
                "tags.id": criteria.tags,
            }
        })
    }
    if (criteria.products && criteria.products.length > 0) {
        query.bool.must.push({
            terms: {
                "id": criteria.products,
            }
        })
    }

    if (criteria.bike) {
        query.bool.must.push({
                nested: {
                    path: "motorcycles",
                    query: {
                        bool: {
                            must: [
                                {terms: {"motorcycles.manufacturerId": [ parseInt( criteria.bike.manufacturer ), 0]}},
                                {terms: {"motorcycles.modelId": [ parseInt( criteria.bike.model), 0]}},
                                {terms: {"motorcycles.from": [ parseInt(criteria.bike.year), 0]}},
                            ]
                        }
                    }
                }
            }
        )

    }

    if (criteria.sizes && criteria.sizes.length > 0) {
        query.bool.must.push({
            terms: {
                "availableSizes.name.keyword": criteria.sizes,
            }
        })
    }
    if (criteria.colors && criteria.colors.length > 0) {
        query.bool.must.push({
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
    if (criteria.tireSpec) {
        const spec = parseTireSpec(criteria.tireSpec);
        if (spec)
            query.bool.must.push(buildTireSpecQuery(spec));
    }

    if (criteria.minPrice > 0 || criteria.maxPrice > 0) {
        const range: any = {}
        if (criteria.minPrice > 0) range.gte = criteria.minPrice
        if (criteria.maxPrice > 0) range.lte = criteria.maxPrice
        query.bool.must.push({range: {minPrice: range}})
    }

    if (criteria.minDiscount && criteria.minDiscount > 0) {
        query.bool.must.push({
            range: {
                discountPercent: {
                    gte: criteria.minDiscount,
                }
            }
        })
    }

    return query
}


function processNormalAggs(aggs, aggName) {
    if (!aggs.buckets) {
        return null
    }
    let elBuckets = aggs.buckets
    const filteredBuckets = []
    for (var b of elBuckets) {

        let data = {name: ""}
        let key = b.key
        let name = b.key;
        let total = b.doc_count;
        if (b.thits) {
            data = b.thits.hits.hits[0]._source.brand

            if (data.name)
                name = data.name
        }


        filteredBuckets.push({
            id: key,
            name: name,

            total: total,
            data: data,
        })
    }

    return {
        name: getFacetGroupName(aggName.replace("_count", "")),
        type: aggName.replace("_count", ""),
        buckets: filteredBuckets.sort((a, b) => (a.name + "").localeCompare(b.name + ""))
    };
}

function processSizes(aggs) {
    let elBuckets = aggs.buckets
    let filteredBuckets = []
    for (var b of elBuckets) {

        try {
            const arr = b.key.split("|")

            if (filteredBuckets.some(fb => fb.name.toLowerCase() === arr[0].toLowerCase())) {
                continue
            }

            filteredBuckets.push({
                id: arr[0],
                name: arr[0],
                orderWeight: parseInt(arr[1]),
                total: b.doc_count,
                data: {}
            })
        } catch (err) {
            logger.error("unable to process size " + JSON.stringify(b))
        }
    }
    return {
        name: "Tallas",
        type: "sizes",
        buckets: filteredBuckets.sort((a, b) => (a.orderWeight > b.orderWeight ? 1 : -1))
    };

}


const colorMap = new Map([
    [1, {code: "black", description: "Negro", tagCategoryId: 1, hex: "#000000"}],
    [2, {code: "brown", description: "Cafe", tagCategoryId: 1, hex: "#a52a2a"}],
    [3, {code: "white", description: "Blanco", tagCategoryId: 1, hex: "#ffffff"}],
    [4, {code: "red", description: "Rojo", tagCategoryId: 1, hex: "#ff0000"}],
    [5, {code: "silver", description: "Plateado", tagCategoryId: 1, hex: "#c0c0c0"}],
    [6, {code: "blue", description: "Azul", tagCategoryId: 1, hex: "#0000ff"}],
    [7, {code: "gray", description: "Gris", tagCategoryId: 1, hex: "#808080"}],
    [8, {code: "yellow", description: "Amarillo", tagCategoryId: 1, hex: "#ffff00"}],
    [9, {code: "green", description: "Verde", tagCategoryId: 1, hex: "#00ff00"}],
    [10, {code: "pink", description: "Rosado", tagCategoryId: 1, hex: "#ffc0cb"}],
    [11, {code: "orange", description: "Naranjo", tagCategoryId: 1, hex: "#ffa500"}],
    [12, {code: "gold", description: "Dorado", tagCategoryId: 1, hex: "#ffd700"}],
    [13, {code: "purple", description: "Purpura", tagCategoryId: 1, hex: "#800080"}],
    [2058, {code: "sky_blue", description: "Celeste", tagCategoryId: 1, hex: "#ADD8E6"}]
]);

function processColors(aggs) {
    let elBuckets = aggs.colors_count.buckets
    let filteredBuckets = []
    for (var b of elBuckets) {

        try {
            const color = colorMap.get(b.key)


            filteredBuckets.push({
                id: b.key,
                name: color.description,
                code: color.code,
                hex: color.hex,
                total: b.doc_count,
            })
        } catch (err) {
            logger.error("unable to process size " + JSON.stringify(b))
        }
    }
    return {name: "Colores", type: "colors", buckets: filteredBuckets};

}

function processModels(aggs) {
    let elBuckets = aggs.buckets
    let filteredBuckets = []
    for (var b of elBuckets) {

        try {
            var model = b.thits.hits.hits[0]._source.model
            var brand = b.thits.hits.hits[0]._source.brand


            filteredBuckets.push({
                id: model.id,
                name: brand.name + " " + model.name,
                total: b.doc_count,
                data: {}
            })
        } catch (err) {
            logger.error("unable to process size " + JSON.stringify(b))
        }
    }
    return {name: "Modelos", type: "models", buckets: filteredBuckets.sort((a, b) => a.name.localeCompare(b.name))};

}

function processCategories(aggs) {
    let elBuckets = aggs.categories_count.buckets
    let filteredBuckets = []
    for (var b of elBuckets) {

        let name = b.categories_metadata.hits.hits[0]._source.name

        filteredBuckets.push({
            id: b.key,
            name: name,
            total: b.doc_count,
            data: {}
        })
    }
    return {
        name: "Categorías",
        type: "categories",
        buckets: filteredBuckets.sort((a, b) => a.name.localeCompare(b.name))
    };

}

const namesMap = {
    "brands": "Marcas",
    "models": "Modelos",
    "sizes": "Tallas",
    "colors": "Colores",
    "categories": "Categorías",
}


function getFacetGroupName(name) {
    if (namesMap[name]) {
        return namesMap[name]
    }
    return name
}


function processTags(tagCountAgg) {

    const groupBy = new Map()
    for (var b of tagCountAgg.buckets) {
        let filter = b.key
        if (!filter.includes("|True|")) {
            continue;
        }

        var arr = filter.split("|")
        if (arr.length !== 6) {
            continue;
        }

        let key = arr[0]
        let name = arr[1]
        let catName = arr[5]

        if (!groupBy.has(catName)) {
            groupBy.set(catName, {name: catName, type: "tags", buckets: []})
        }

        groupBy.get(catName).buckets.push({
            id: key,
            name: name,
            total: b.doc_count
        })


    }

    return [...groupBy.values()]
}


/**
 * "Orden Motomundi": default ranking of the product lists, our own "relevance".
 * Each product gets a score from what it sells, how new it is, its manual weight, whether it is
 * on sale and its stock. Tune the weights here; a weight of 0 turns a signal off.
 */
export const MOTOMUNDI_ORDER = "motomundi";

export const MOTOMUNDI_SCORE = {
    sales: 3,        // log10(1 + unitsSold): 10 sold ≈ 1, 100 ≈ 2, 1000 ≈ 3
    manual: 2,       // log10(1 + orderWeight), only orderWeight > 0
    novelty: 2,      // 1 when created in the last 15 days, 0.5 at ~2 months, fades after
    isNew: 1.5,      // flagged as new (isNew)
    discount: 1,     // on sale (hasDiscount)
    stock: 0.5,      // log10(1 + universalQuantity): favors sizes/colors in stock
};

export function withMotomundiScore(query, keepTextRelevance = false) {
    const w = MOTOMUNDI_SCORE;
    const functions: any[] = [
        // base, so a product without any signal still scores (and a search keeps its text score)
        {filter: {match_all: {}}, weight: 1},
    ];
    if (w.sales > 0)
        // only positive values: unitsSold can be negative (returns) and log1p(-1) = -Infinity breaks the query
        functions.push({
            filter: {range: {unitsSold: {gt: 0}}},
            field_value_factor: {field: "unitsSold", modifier: "log1p", missing: 0},
            weight: w.sales,
        });
    if (w.manual > 0)
        functions.push({
            filter: {range: {orderWeight: {gt: 0}}},
            field_value_factor: {field: "orderWeight", modifier: "log1p", missing: 0},
            weight: w.manual,
        });
    if (w.novelty > 0)
        functions.push({gauss: {createDate: {origin: "now", offset: "15d", scale: "45d", decay: 0.5}}, weight: w.novelty});
    if (w.isNew > 0)
        functions.push({filter: {term: {isNew: true}}, weight: w.isNew});
    if (w.discount > 0)
        functions.push({filter: {term: {hasDiscount: true}}, weight: w.discount});
    if (w.stock > 0)
        functions.push({
            filter: {range: {universalQuantity: {gt: 0}}},
            field_value_factor: {field: "universalQuantity", modifier: "log1p", missing: 0},
            weight: w.stock,
        });

    return {
        function_score: {
            query,
            functions,
            score_mode: "sum",
            // a text search keeps its relevance (multiplied); a category list ranks by the score only
            boost_mode: keepTextRelevance ? "multiply" : "replace",
        },
    };
}

export async function search(criteria, domainId) {

    let query
    let limit


    let collection: any;
    let sort : any = [];

    if (criteria.orderBy) {
        if (criteria.orderBy === MOTOMUNDI_ORDER) {
            // ranking score (see withMotomundiScore), ties by best sellers then name
            sort.push({"_score": "desc"}, {"unitsSold": "desc"}, {"name.keyword": "asc"})
        }
        else if (criteria.orderBy === "bestseller") {
            sort.push({"unitsSold": "desc"})
        }
        else if (criteria.orderBy.includes("newest")) {
            sort.push({"createDate": "desc"})
        }
        else if (criteria.orderBy.includes("price")) {
            sort.push({"minPrice": criteria.orderBy.includes("desc") ? "desc": "asc" })
        }else if (criteria.orderBy.includes("motoOrderWeight")) {
            sort.push({ "motoOrderWeight": "desc"  })
        }
        else{
            sort.push( {"brand.name.keyword": "asc"}, {'name.keyword': 'asc'})
        }

    }else{

    }



    if (criteria.collectionId && criteria.collectionId !== "") {
        let collectionSort: any = null;
        ({query: query, limit: limit, sort: collectionSort, collection} = await buildQueryByCollectionId(criteria, domainId));
        if (collection)
            criteria.collection = collection

        if(!criteria.orderBy)
            sort = collectionSort

        if (criteria.limit > 0)
            limit = criteria.limit
    } else {
        query = buildQueryByCriteria(criteria, domainId);
        limit = criteria.limit ? parseInt(criteria.limit) : 60;
    }


    if (criteria.orderBy === MOTOMUNDI_ORDER)
        query = withMotomundiScore(query, !!criteria.sword)

    let offset = criteria.offset ? parseInt(criteria.offset) : 0;


    var bodyRq = {
        index: getIndexName(domainId),
        aggs: aggs,
        query: query,
        from: offset,
        size: limit,
        sort: sort && sort.length > 0 ? sort : undefined,
        _source: {
            excludes: [
                "categories",
                "parentCategories",
      //          "features",
                "sword",
                "properties",
                "propertiesMap",
                "productItems",
                "motorcycles",
                "model",
                "tags",
                "priceComponents",
                "discounts",
                "salesTaxes",
                "googleProductCategory",
                "departments",
                "mercadoLibre",
                "summary"
            ]
        }

    };

    const response = await getElClient().search(bodyRq)

    var imgHelper = new ProductImageHelper()
    const products = response.hits.hits.map(h => {
        const p = {...h._source}

        p.url = getLink(p)
        p.coverImages = {
            "150": imgHelper.getUrl(p.image, 150, domainId),
            "300": imgHelper.getUrl(p.image, 300, domainId),
            "600": imgHelper.getUrl(p.image, 600, domainId),
            "800": imgHelper.getUrl(p.image, 800, domainId),

        }
        p.price = {
            discount: 0,
            price: p.minPrice,
        }

        if (p.image) {
            p.imageUrl = imgHelper.getUrl(p.image, 300, domainId)
        }

        p.sizes = [];
        var sizes = p.features.filter( f => f.type === 0)



        for(var size of sizes){

            var isAvl = p.availableSizes.some(avl => avl.name === size.name)
            p.sizes.push({
                id: size.id,
                name: size.name,
                isAvailable: isAvl,
            });
        }
        p.features = undefined;
        p.availableSizes = undefined;


        return p
    })

    const totalItems = response.hits.total.value;

    // process aggregates
    const filters = []
    for (var aggName in response.aggregations) {

        if (!aggName.includes("_count")) {
            continue;
        }

        if (aggName.includes("tags_count")) {
            const filterByTags = processTags(response.aggregations[aggName])
            filterByTags.forEach(tag => filters.push(tag))

        } else if (aggName.includes("categories_count")) {
            filters.push(processCategories(response.aggregations[aggName]))

        } else if (aggName.includes("sizes_count")) {
            filters.push(processSizes(response.aggregations[aggName]))

        } else if (aggName.includes("colors_count")) {
            filters.push(processColors(response.aggregations[aggName]))

        } else if (aggName.includes("models_count")) {
            filters.push(processModels(response.aggregations[aggName]))

        } else {
            const ret = processNormalAggs(response.aggregations[aggName], aggName);


            if (ret && ret.buckets.length > 0)
                filters.push(ret)

        }
    }




    return {
        totalHits: totalItems,
        query: {
            description: await getQueryDescription(criteria, filters, domainId),
            body: criteria.debug ? query : undefined,
        },
        offset: offset,
        limit: limit,
        filters,
        products,

    }

}


export async function getQueryDescription(criteria, filters, domainId) {
    let category, brand ;

    let description = ""

    if (criteria.categories?.length === 1) {
        category = await categoryTreeService.findCategory(parseInt(criteria.categories[0]), domainId)
    }

    if (criteria.brands?.length === 1) {
        brand = getData(Number(criteria.brands[0]), "brands", filters)

    }

    if (criteria.collection)
        return criteria.collection.name

    if (category && brand)
        return category.name + " " + brand.name
    if (category)
        return category.name + " "
    if (brand)
        return "Equipamiento, ropa y accesorios para motociclistas de " + brand.name
    if (criteria.sword)
        description = `Por '${criteria.sword}' hemos encontrado`;
    else if (criteria.minPrice > 0 || criteria.maxPrice > 0)
        description = getPriceRangeDescription(criteria.minPrice, criteria.maxPrice);

    return description.trim()
}

const formatClp = (n: number) => "$" + String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ".")

function getPriceRangeDescription(minPrice, maxPrice) {
    if (minPrice > 0 && maxPrice > 0)
        return `Regalos de ${formatClp(minPrice)} a ${formatClp(maxPrice)}`
    if (maxPrice > 0)
        return `Regalos de ${formatClp(maxPrice)} o menos`
    return `Regalos sobre ${formatClp(minPrice)}`
}

function getData(id, type, filters) {
    const filter = filters.find(f => f.type === type);
    if (!filter)
        return null

    return filter.buckets.find(b => b.id === id)
}


/**
 * Values for the tire finder dropdowns of a category list.
 * Returns enabled=false unless the category is Neumáticos (10) or one of its descendants.
 */
export async function getTireFinder(categoryId, domainId) {
    const disabled = {enabled: false, specs: []};
    if (!categoryId || isNaN(categoryId)) return disabled;

    const category = await categoryTreeService.findCategory(categoryId, domainId);
    if (!category || !categoryTreeService.isOrHasParent(categoryId, TIRE_CATEGORY_ID))
        return disabled;

    const query = buildQueryByCriteria({categories: [categoryId]}, domainId);
    const response = await getElClient().search({
        index: getIndexName(domainId),
        size: 0,
        query,
        aggs: {
            specs: {terms: {field: "tireSpecs.tireSpec.keyword", size: 2000}},
        },
    });

    const specs = [];
    for (const b of response.aggregations?.specs?.buckets ?? []) {
        const m = String(b.key).match(/^w(\d+)a(\d+)r(\d+)$/);
        if (!m) continue;
        specs.push({
            tireSpec: b.key,
            width: parseInt(m[1]),
            aspectRatio: parseInt(m[2]),
            rimSize: parseInt(m[3]),
            total: b.doc_count,
        });
    }
    specs.sort((a, b) => a.width - b.width || a.aspectRatio - b.aspectRatio || a.rimSize - b.rimSize);

    return {enabled: true, categoryId, specs};
}
