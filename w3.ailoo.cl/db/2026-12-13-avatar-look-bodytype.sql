-- "Mi look": body type of the generic avatar chosen by the customer (rectangle, triangle, trapezoid, oval,
-- inverted_triangle). NULL = the original avatar of the gender. Not used when the look is made on the customer's photo.
ALTER TABLE `avatarlook`
  ADD COLUMN `BodyType` varchar(20) DEFAULT NULL AFTER `Gender`;
ALTER TABLE `avatarlooksaved`
  ADD COLUMN `BodyType` varchar(20) DEFAULT NULL AFTER `Gender`;
