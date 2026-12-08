import {Router} from "express";
import {listReviews, reviewsMediaCounts, reviewsStats} from "../db/reviews.js";
import container from "../container/index.js";
import {findRewardedReviewIds, getReviewPointsProgram} from "../services/reviewPointsService.js";
import {findAnswersByReviews, findDimensionAverages} from "../db/reviewTemplates.js";


const router = Router(); // Create a router instead of using 'app'

router.get("/:domainId/reviews/list", async (req, res, next) => {
  try {
    const domainId = parseInt(req.params.domainId);
    const {
      productId,
      modelId,
      rating,
      orderBy,
      orderDir,
      limit,
      offset,
      media,
    } = req.query

    const { rows, total } : any = await listReviews({productId, modelId, rating, orderBy, orderDir, limit, offset, media}, domainId)

     var pids = rows.map(r => r.ProductId);
    const productService = container.resolve('productsService');
    const products = await productService.findProducts(pids, domainId);

    const rewardedIds = await findRewardedReviewIds(rows.map(r => r.Id));

    // each reviewer's answers to the product's review questions (empty when the tables are not there yet)
    const reviewAnswers = await findAnswersByReviews(rows.map(r => r.Id), domainId).catch(e => {
      console.error("findAnswersByReviews", e)
      return new Map()
    })

    const map = new Map()

    products.forEach(p => { map.set(p.id, p) })



    res.json({
      total: total,
      offset: offset,
      limit: limit,
      "reviews": rows.map(r => {


        let product= null;
        if(map.has(r.ProductId))
          product = map.get(r.ProductId)

        let configuration = null
        if(r.Config?.length > 0){
          configuration = JSON.parse(r.Config)
        }

        return {
          comment: r.Comment,
          rating: r.Rating,
          id: r.Id,
          date: r.Date,
          "likes": r.Likes,
          "dislikes": r.Dislikes,
          "model": r.ModelName,
          "modelId": r.ModelId,
          user: r.Username,
          party: {
            "id": r.PartyId,
            "name": r.PartyName
          },
          configuration,
          videoUrl: r.VideoUrl || null,
          answers: reviewAnswers.get(r.Id) || [],
          receivedPoints: rewardedIds.has(r.Id),
          product: product ? {
            id: product.id,
            image: product.image,
            name: product.name,
            brand: product.brand,
            fullName: product.fullName,
          } : null,

        };
      })


    })
  } catch (e) {
    next(e)
  }

})

router.get("/:domainId/reviews/points-program", (req, res) => {
  res.json(getReviewPointsProgram())
})

router.get("/:domainId/reviews/dimensions", async (req, res, next) => {
  // Average answers to the product's review questions (review templates), for the product page
  try {
    const domainId = parseInt(req.params.domainId);
    const productId = parseInt(String(req.query.productId)) || 0
    const modelId = parseInt(String(req.query.modelId)) || 0
    if (!productId) return res.json({productId: 0, totalReviews: 0, dimensions: []})

    res.json(await findDimensionAverages(productId, modelId, domainId))
  } catch (e) {
    next(e)
  }
})

router.get("/:domainId/reviews/stats", async (req, res, next) => {

  try {
    const domainId = parseInt(req.params.domainId);
    const productId = parseInt(req.query.productId);
    const modelId = req.query.modelId || 0

    let avgRating = 0

    const rs = {
      "groups": [
  /*      {
          "totalReviews": 1,
          "ratingGroup": 5
        }*/
      ],
      "totalReviews": 0,
      "avgRating": 5.0
    }
    const reviews: any = await reviewsStats(productId, modelId, domainId)
    for (var review of reviews)
    {
      rs.groups.push({
        totalReviews: review.TotalReviews,
        ratingGroup: review.RatingGroup
      });

      rs.totalReviews += review.TotalReviews;

      avgRating += (review.RatingGroup * review.TotalReviews);
    }

    rs.avgRating = 0;
    if (avgRating > 0)
      rs.avgRating = avgRating / rs.totalReviews;

    // counts for the "Con fotos" / "Con vídeos" filters
    const media = await reviewsMediaCounts(productId, parseInt(String(modelId)) || 0, domainId)
      .catch(e => { console.error("reviewsMediaCounts", e); return {withPhotos: 0, withVideos: 0} })
    Object.assign(rs, {totalWithPhotos: media.withPhotos, totalWithVideos: media.withVideos})


    res.json(rs)
  } catch (e) {
    next(e)
  }

})


export default router