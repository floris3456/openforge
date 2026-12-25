import { expect, test } from "bun:test"
import { classNames, missingNames } from "../script/check-styles"

test("reads class names as source writes them, however the sheet escapes them", () => {
  const css = String.raw`.flex{display:flex}.h-\[1\.5px\]:hover,.p-1\.5>.\32xl\:grid{}.a\2c b{margin:.5rem 0.25px}@media (x){.dark\:bg-x{color:#fff}}`
  expect([...classNames(css)]).toEqual(["flex", "h-[1.5px]", "p-1.5", "2xl:grid", "a,b", "dark:bg-x"])
})

test("names the styles a built page lost", () => {
  const wanted = String.raw`.flex{} .p-1\.5{} .w-full{}`
  expect(missingNames(wanted, String.raw`.flex{}.p-1\.5{}.w-full{}`)).toEqual([])
  expect(missingNames(wanted, ".flex{}")).toEqual(["p-1.5", "w-full"])
})
