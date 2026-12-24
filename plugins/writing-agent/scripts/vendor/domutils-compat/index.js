// Cheerio 1.x and css-select 5 expect domutils 3's tag helpers.
// Keep the ^3 API for those callers. All traversal uses the patched domutils 4.
export * from 'domutils-v4'
export { isTag, isCDATA, isText, isComment, isDocument, hasChildren } from 'domhandler'
