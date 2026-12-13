-- "Mi look": every generated look is kept in "Mis looks". SavedLookId = the saved look being edited.
ALTER TABLE avatarlook ADD COLUMN SavedLookId int NULL AFTER ImageId;
