import { expect, test } from 'nsh/test'
import { addRecentSearch } from './recentSearches'

test('最近搜索：新的在前、重复的提前、半截词换掉、最多 8 条', () => {
  expect(addRecentSearch(['问卷'], ' 自定义 ')).toEqual(['自定义', '问卷'])
  expect(addRecentSearch(['问卷', '自定义'], '自定义')).toEqual(['自定义', '问卷'])
  expect(addRecentSearch(['自定', '问卷'], '自定义')).toEqual(['自定义', '问卷'])
  expect(addRecentSearch(['问卷'], '  ')).toEqual(['问卷'])
  expect(addRecentSearch(['1', '2', '3', '4', '5', '6', '7', '8'], 'x')).toEqual(['x', '1', '2', '3', '4', '5', '6', '7'])
})
