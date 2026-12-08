import {reviewsUpload, validateJWT} from "../../../server.js";
import {db as drizzleDb} from "../../../db/drizzle.js";
import {deleteReview, partyPendingReviews, partyPendingReviewsByEmail, partyReviewed} from "../../../db/reviews.js";
import container from "../../../container/index.js";
import {uploadImagesAilooCDN} from "../../../services/cdnService.js";
import {Router} from "express";
import {and, asc, desc, eq, ne} from "drizzle-orm";
import schema from "../../../db/schema.js";
import {findReviewPoints} from "../../../services/reviewPointsService.js";
import {
    findReviewForm,
    parseJsonList,
    ReviewAnswerError,
    saveReviewAnswers,
    validateAnswers,
    findAnswersByReviews,
} from "../../../db/reviewTemplates.js";

const router = Router(); // Create a router instead of using 'app'

const {
    geographicBoundary,
    postalAddress,
    review,
} = schema

const productService = container.resolve('productsService');

router.delete("/:domainId/account/reviews/:id", validateJWT, async (req, res, next) => {
    try{
        const reviewId = parseInt(req.params.id);
        const domainId = parseInt(req.params.domainId);


        await deleteReview(reviewId, req.user.id, domainId)

        res.json({})
    }catch(e){
        next(e)
    }
})

router.get("/:domainId/account/reviews", validateJWT, async (req, res, next) => {
    try {
        const domainId = parseInt(req.params.domainId);
        const userId = req.user.id;

        const userDb = await drizzleDb.query.user.findFirst({
            where: (user, {eq}) => eq(user.id, userId),
            with: {
                person: true
            }
        })

        const rows: any = await partyPendingReviewsByEmail(userDb.id, userDb.username, domainId)

        const reviewsRows: any = await partyReviewed(userDb.id, domainId)
        const reviewPoints = await findReviewPoints(reviewsRows.map(r => r.Id))
        // answers to the review questions (review templates); empty when the tables are not there yet
        const reviewAnswers = await findAnswersByReviews(reviewsRows.map(r => r.Id), domainId).catch(e => {
            console.error("findAnswersByReviews", e)
            return new Map()
        })


        const pendingProducts = rows.map(r => r.ProductId)
        const reviewedProducts = reviewsRows.map(r => r.ProductId)


        const productService = container.resolve('productsService');
        var products = await productService.findProducts([...pendingProducts, ...reviewedProducts], domainId)

        res.json({
            reviewed: reviewsRows.filter(r1 => products.find(p => r1.ProductId === p.id)).map(r => {
                const product = products.find(p => r.ProductId === p.id)

                let configuration = null
                try{
                    configuration = r.Model && r.Model.length > 0 ? JSON.parse(r.Model) : null
                }catch{}

                return {
                    product: product ? {
                        id: product.id,
                        name: product.name,
                        linkName: product.linkName,
                        fullName: product.fullName,
                        minPrice: product.minPrice,
                        image: product.image,
                        brand: product.brand,
                        parentCategories: product.parentCategories
                    } : null,
                    invoiceId: r.InvoiceId,
                    invoiceDate: r.InvoiceDate,
                    invoiceNumber: r.InvoiceNumber,
                    price: r.Price,
                    invoiceType: r.InvoiceType,
                    productItemId: r.Id,
                    review: {
                        id: r.Id,
                        title: r.Title,
                        body: r.Comments,
                        date: r.Date,
                        rating: r.Rating,
                        state: r.State,
                        points: reviewPoints.get(r.Id) || null,
                        likes: r.Likes,
                        dislikes: r.Dislikes,
                        videoUrl: r.VideoUrl,
                        pros: null,
                        cons: null,
                        configuration: configuration ,
                        answers: reviewAnswers.get(r.Id) || [],
                    }
                }
            }),
            pending: rows.filter(r1 => products.find(p => r1.ProductId === p.id)).map(r => {
                const product = products.find(p => r.ProductId === p.id)

                return {
                    id: product.id,

                    product: product ? {
                        id: product.id,
                        name: product.name,
                        linkName: product.linkName,
                        fullName: product.fullName,
                        minPrice: product.minPrice,
                        image: product.image,
                        brand: product.brand,
                        parentCategories: product.parentCategories,

                    } : null,
                    invoiceId: r.InvoiceId,
                    invoiceDate: r.InvoiceDate,
                    invoiceNumber: r.InvoiceNumber,
                    price: r.Price,
                    invoiceType: r.InvoiceType,
                    productItemId: r.ProductItemId,

                }
            })
        })

    } catch (e) {
        next(e)
    }
})

// Product-specific questions of the review form (review templates) plus the reviewer's saved profile values.
// templateId 0 = no template applies: show only the classic fields.
router.get("/:domainId/account/reviews/form", validateJWT, async (req, res, next) => {
    try {
        const domainId = parseInt(req.params.domainId);
        const productItemId = parseInt(req.query.productItemId as string) || 0;
        let productId = parseInt(req.query.productId as string) || 0;

        if (!productId && productItemId) {
            const product = await productService.findProductByProductItem(productItemId, domainId)
            productId = product ? product.id : 0
        }

        if (!productId)
            return res.status(400).json({error: 'productId is required'});

        const userDb = await drizzleDb.query.user.findFirst({
            where: (user, {eq}) => eq(user.id, req.user.id),
        })

        res.json(await findReviewForm(productId, domainId, userDb?.personId || 0))
    } catch (e) {
        next(e)
    }
})

router.post("/:domainId/account/reviews/add", validateJWT, reviewsUpload,    async (req, res, next) => {
        try {
            const {domainId} = req.params;
            const {productItemId, productId, rating, title, comment, videoUrl, invoiceId, answers, profile} = req.body;
            const userId = req.user.id

            // Validation
            if (!productItemId && !productId) {
                return res.status(400).json({
                    error: 'Product item ID is required'
                });
            }

            if (!rating || rating < 0 || rating > 5) {
                return res.status(400).json({
                    error: 'Valid rating (0-5) is required'
                });
            }

            // Title and comment are optional: a stars-only review is published but earns no points.
            // Points are awarded after approval, see services/reviewPointsService.ts

            let product

            if (productItemId)
                product = await productService.findProductByProductItem(parseInt(productItemId), domainId)
            else
                product = await productService.findProduct(parseInt(productId), domainId)

            // Template questions: validated before anything is stored or uploaded.
            // Clients that do not send "answers" (older app versions) keep working as before.
            const form = await findReviewForm(product.id, parseInt(domainId), 0)
            let templateAnswers = null
            if (form.templateId > 0 && answers !== undefined) {
                try {
                    templateAnswers = validateAnswers(form, parseJsonList(answers), parseJsonList(profile))
                } catch (e) {
                    if (e instanceof ReviewAnswerError)
                        return res.status(400).json({error: e.message});
                    throw e
                }
            }

            // Process uploaded images from memory buffer
            const uploadedImages = req.files && req.files.images ? req.files.images.map(file => ({
                fieldname: file.fieldname,
                originalName: file.originalname,
                mimetype: file.mimetype,
                size: file.size,
                buffer: file.buffer, // The actual file data in memory
                encoding: file.encoding
            })) : [];


            let cdnResp = null;
            if (uploadedImages.length > 0) {
                cdnResp = await uploadImagesAilooCDN(uploadedImages, domainId);
            }

            const userDb = await drizzleDb.query.user.findFirst({
                where: (user, {eq}) => eq(user.id, userId),
                with: {
                    person: true
                }
            })

            var name = ""
            if (userDb.person)
                name = userDb.person.firstName

            var location = ""
            if (invoiceId) {
                var orderDb = await drizzleDb.query.saleOrder.findFirst({
                    where: (saleOrder, {eq}) => eq(saleOrder.invoiceId, parseInt(invoiceId)),
                })


                if (orderDb && orderDb.shippedToId > 0) {
                    const addresses = await drizzleDb.select()
                        .from(postalAddress)
                        .leftJoin(
                            geographicBoundary,
                            eq(postalAddress.comunaId, geographicBoundary.id)
                        )
                        .where(eq(postalAddress.postalAddressId, orderDb.shippedToId))
                        .limit(1)

                    if (addresses.length > 0 && addresses[0].geographicboundary) {
                        const geo = addresses[0].geographicboundary
                        if (geo)
                            location = geo.name
                    }
                }
            }

            const [result] = await drizzleDb.insert(review).values({
                rating: rating * 2,           // e.g., 5
                title: title?.trim() || '',             // e.g., "Excellent Helmet!"
                name: name,           // e.g., "Diego Rosas"
                location: location,           // e.g., "Santiago"
                videoUrl: videoUrl,
                comments: comment?.trim() || '',        // e.g., "Very comfortable at high speeds."
                date: new Date(),              // Current timestamp
                productId: product.id,     // The product being reviewed
                userId: userId,   // Optional: Link to a registered user
                domainId: domainId,                   // Your current domain
                model: cdnResp ? JSON.stringify(
                    {
                        images: cdnResp.uploads.map(u => {
                            return {id: u.imageId}
                        })
                    }) : null
            });

            console.log("Review created with ID:", result.insertId);
            const reviewId = result.insertId;

            if (templateAnswers) {
                try {
                    await saveReviewAnswers(reviewId, form.templateId, templateAnswers.answers,
                        templateAnswers.profile, userDb.personId || 0)
                } catch (e) {
                    // keep the review and its answers together: undo the review so the customer can retry
                    await deleteReview(reviewId, userId, domainId)
                    throw e
                }
            }


            res.json({
                reviewId: reviewId,
                uploads: cdnResp,
                images: uploadedImages.map(ui => {
                    return {
                        originalName: ui.originalName,
                        size: ui.size,
                        encoding: ui.encoding,
                        mimetype: ui.mimetype
                    };
                }),
            })
        } catch (e) {
            next(e)
        }
    })

export default router
