import {pool} from "../connections/mysql.js";
import {RowDataPacket} from "mysql2";


export const partyPendingReviews = async function (partyId, domainId) {

  const connection = await pool.getConnection();

  try {
    const [rows] = await connection.execute(
        `
   select p.*, 
        i.Id as InvoiceId,
        i.Type   as InvoiceType,
        i.Date   as InvoiceDate,
        ii.ProductItemId,
        ii.Amount as Price
   from Invoice i 
join Party pty on i.ReceivedById = pty.Id
join User u on u.PersonId = pty.Id
join InvoiceItem ii on i.Id = ii.InvoiceId
join ProductItem p on p.Id = ii.ProductItemId
join Product prod on prod.Id = p.ProductId
left outer join Review r on p.ProductId = r.ProductId and r.UserId = u.Id
where i.Deleted = 0 and i.SaleTypeId in (1,3)
and prod.Deleted = 0
and r.Id is null
and pty.Id = ?
group by p.Id
`, [partyId]);


    return rows;
  } catch (error) {
    console.log(error);
  } finally {
    await connection.release();
  }

}

export const partyPendingReviewsByEmail = async function (userId, email, domainId) {

  const connection = await pool.getConnection();

  try {
    const [rows] = await connection.execute(
        `
            select p.*,
                   i.Id      as InvoiceId,
                   i.Type    as InvoiceType,
                   i.Date    as InvoiceDate,
                   i.ReceivedById,
                   ii.ProductItemId,
                   ii.Amount as Price
            from Invoice i
                     join Party pty on i.ReceivedById = pty.Id
                     join InvoiceItem ii on i.Id = ii.InvoiceId
                     join ProductItem p on p.Id = ii.ProductItemId
                     join Product prod on prod.Id = p.ProductId

            where i.Deleted = 0
              and i.SaleTypeId in (1, 3)
              and i.DomainId = ?
              and prod.Deleted = 0
              and i.ReceivedById in
                  (select pty.Id from Party pty where pty.email in (?) and pty.DomainId = ?)

              and prod.Id not in (select rev.ProductId from Review rev where rev.UserId = ?)
            group by p.Id;
`, [domainId, email, domainId, userId]);


    return rows;
  } catch (error) {
    console.log(error);
  } finally {
    await connection.release();
  }

}


export const deleteReview = async (reviewId, userId, domainId) => {

  const connection = await pool.getConnection();

  try {
    const [rows] = await connection.execute(
        `DELETE FROM Review WHERE Id = ? AND DomainId = ? AND UserId = ?
`, [reviewId, domainId, userId]);


    return rows;
  } catch (error) {
    console.log(error);
  } finally {
    await connection.release();
  }

}

export const partyReviewed = async function (userId, domainId) {

  const connection = await pool.getConnection();

  try {
    const [rows] = await connection.execute(
        `
select r.*,
       i.Id     as InvoiceId,
       i.Number as InvoiceNumber,
       i.Type   as InvoiceType,
       i.Date   as InvoiceDate,
       ii.ProductItemId,
       ii.Amount as Price
from review r
         join user u on r.UserId = u.Id
         join product p on r.ProductId = p.Id
         left outer join invoice i on i.ReceivedById = u.PersonId
         left outer join invoiceitem ii on i.Id = ii.InvoiceId
where u.Id = ?
  and r.IsDeleted = 0
  -- and r.State = 2
group by r.Id
order by r.Id desc;

`, [userId]);


    return rows;
  } catch (error) {
    console.log(error);
  } finally {
    await connection.release();
  }

}



/** Reviews with customer photos / with a video (r.Model holds the review's json config with "images"). */
const HAS_PHOTOS_SQL = `(r.Model like '%"images"%' and r.Model not like '%"images":[]%' and r.Model not like '%"images": []%' and r.Model not like '%"images":null%')`
const HAS_VIDEO_SQL = `(coalesce(r.VideoUrl, '') <> '')`

export const listReviews = async function (rq, domainId)  : Promise<any> {
  const connection = await pool.getConnection();

  try {
    const limit = parseInt(rq.limit) || 10;
    const offset = parseInt(rq.offset) || 0;
    const productId = parseInt(rq.productId);
    let modelId = 0;

    if(rq.modelId > 0)
      modelId = rq.modelId;

    // 1. Safe Rating Logic
    let ratingSql = "";
    const ratingMap = {
      5: "(10)",
      4: "(8, 9)",
      3: "(6, 7)",
      2: "(4, 5)",
      1: "(0, 3)"
    };
    if (rq.rating && ratingMap[rq.rating]) {
      ratingSql = ` AND r.Rating in ${ratingMap[rq.rating]} `;
    }

    // "Con fotos" / "Con vídeos" filters (fixed SQL, no user input)
    let mediaSql = "";
    if (rq.media === "photos") mediaSql = ` AND ${HAS_PHOTOS_SQL} `;
    else if (rq.media === "videos") mediaSql = ` AND ${HAS_VIDEO_SQL} `;

    // 2. DEFEND AGAINST SQL INJECTION (Whitelist)
    const allowedSortColumns = ['date', 'rating', 'likes'];
    const sortColumn = allowedSortColumns.includes(rq.orderBy) ? rq.orderBy : 'Date';
    const sortDir = rq.orderDir?.toLowerCase() === 'asc' ? 'ASC' : 'DESC';

    const sql = `
      SELECT SQL_CALC_FOUND_ROWS r.Id, r.ProductId, r.ProductItemId, r.Comments as Comment, r.Rating, r.Date, r.Likes, r.Dislikes,
             m.id as ModelId, m.name as ModelName, u.Id as UserId, u.Username, r.Model as Config, r.VideoUrl,
             pty.Id as PartyId, pty.Name as PartyName
      FROM Review as r
      JOIN User u ON r.UserId = u.Id
      JOIN product p ON r.ProductId = p.Id
      LEFT OUTER JOIN model m ON p.ModelId = m.Id
      LEFT OUTER JOIN Party pty ON pty.Id = u.PersonId
      WHERE r.DomainId = ?
     --   AND r.IsEvaluation = 1
        AND r.State = 2
        AND r.ProductId in (
            select Id from Product where Id = ? or ModelId = ?
            )
        ${ratingSql}
        ${mediaSql}
      ORDER BY ${sortColumn} ${sortDir}
      LIMIT ${offset}, ${limit}`;

    const [rows] = await connection.execute(sql, [domainId, productId, modelId]) ;

    const [countResult] = await connection.execute("SELECT FOUND_ROWS() as total");
    const total = countResult[0].total;


    return {  rows, total };

  } catch (error) {
    console.error("Database Error:", error);
    throw error; // Re-throw so the API caller knows something went wrong
  } finally {
    await connection.release();
  }
};

export const reviewsStats = async function (productId, modelId, domainId) {
  const connection = await pool.getConnection();

  try {


    const sql = `
 
select 
    floor ( (r.Rating / 2) ) as RatingGroup, 
    count(distinct r.Id) as TotalReviews
from Review as r
         join User u on r.UserId = u.Id
         join product p on r.ProductId = p.Id
         left outer join model m on p.ModelId = m.Id
         left outer join Party pty on pty.Id = u.PersonId
where r.DomainId = ?
  and r.State = 2
     AND r.ProductId in (select Id
                      from Product
                      where Id = ? or ModelId = ?
  )

group by  RatingGroup;`;

    const [rows] = await connection.execute(sql, [domainId, productId, modelId]);

    return rows;

  } catch (error) {
    console.error("Database Error:", error);
    throw error; // Re-throw so the API caller knows something went wrong
  } finally {
    await connection.release();
  }
};

/** How many approved reviews of the product (or its model) have customer photos / a video. */
export const reviewsMediaCounts = async function (productId, modelId, domainId) {
  const [rows]: any = await pool.query(`
    select coalesce(sum(${HAS_PHOTOS_SQL}), 0) as WithPhotos, coalesce(sum(${HAS_VIDEO_SQL}), 0) as WithVideos
      from Review r
     where r.DomainId = ? and r.State = 2
       and r.ProductId in (select Id from Product where Id = ? or (? > 0 and ModelId = ?))`,
    [domainId, productId, modelId, modelId]);

  return {withPhotos: Number(rows[0]?.WithPhotos || 0), withVideos: Number(rows[0]?.WithVideos || 0)};
};
