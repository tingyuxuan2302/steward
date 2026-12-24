import { Text, View, signal } from "nsh";
import { type CalendarEntry, DatePicker, type DatePickerValue } from "nsh/base";
import { formatRemind, todayKey } from "../format";
import { Icon } from "./Icon";

const WEEKDAYS = ["日", "一", "二", "三", "四", "五", "六"];
/** 一天的格子边长 */
const CELL = 32;

/** 日历的一格：前后翻页、年月切换、星期、月 / 年、天；状态全靠 group-* 类，画一次不重画 */
function CalendarCell(props: { item: CalendarEntry }) {
  const k = props.item.kind;
  if (k === "previous" || k === "next")
    return (
      <View
        class="h-8 w-8 items-center justify-center rounded-md group-hover:bg-muted group-disabled:opacity-40"
        style={{ alignSelf: k === "previous" ? "flex-start" : "flex-end" }}
      >
        <Text class="text-sm text-foreground">
          {k === "previous" ? "‹" : "›"}
        </Text>
      </View>
    );
  if (k === "monthToggle" || k === "yearToggle")
    return (
      <Text
        class="px-0.5 text-sm font-medium text-foreground group-selected:text-primary"
        style={{ textAlign: k === "monthToggle" ? "right" : "left" }}
      >
        {k === "monthToggle"
          ? `${props.item.value} 月`
          : `${props.item.value} 年`}
      </Text>
    );
  if (k === "weekday")
    return (
      <Text
        class="text-center text-xs text-muted-foreground"
        style={{ minWidth: CELL }}
      >
        {WEEKDAYS[props.item.value]}
      </Text>
    );
  if (k === "month" || k === "year")
    return (
      <View
        class="px-0.5 pt-1"
        style={{ minWidth: (7 * CELL) / (k === "month" ? 3 : 5) }}
      >
        <View class="h-8 items-center justify-center rounded-md group-hover:bg-muted group-aria-selected:bg-primary group-disabled:opacity-40">
          <Text class="text-sm text-foreground group-aria-selected:text-primary-foreground">
            {k === "month"
              ? `${props.item.value} 月`
              : String(props.item.value)}
          </Text>
        </View>
      </View>
    );
  return (
    <View class="items-center justify-center pt-1" style={{ minWidth: CELL }}>
      <View
        class={`${props.item.today ? "bg-muted" : ""} h-8 w-8 items-center justify-center rounded-md border border-transparent group-hover:bg-muted group-aria-selected:bg-primary group-focus-visible:border-primary/40`}
      >
        <Text
          class="text-sm text-foreground group-data-outside:text-muted-foreground group-aria-selected:text-primary-foreground group-disabled:opacity-40"
          style={{ fontVariant: ["tabular-nums"] }}
        >
          {String(props.item.value)}
        </Text>
      </View>
    </View>
  );
}

/**
 * 选提醒时间：触发器显示「12/21 10:00」，点开日历选天、下面改几点。值是本机时间 YYYY-MM-DDTHH:mm。
 * 今天以前的天不能选；没说几点的默认 10:00。
 */
export function RemindPicker(props: {
  value: string | null;
  onChange: (v: string | null) => void;
  testID?: string;
  disabled?: boolean;
  placeholder?: string;
}) {
  const open = signal(false);
  const onChange = ({ value }: { value: DatePickerValue }) =>
    props.onChange(typeof value === "string" ? value : null);
  return (
    <DatePicker
      value={props.value}
      onChange={onChange}
      onOpenChange={({ open: o }) => open.set(o)}
      disabled={props.disabled}
      accessibilityLabel={props.placeholder ?? "提醒时间"}
      timePrecision="minute"
      defaultTime="10:00"
      firstDayOfWeek={1}
      disabledMatcher={{ before: todayKey() }}
      offset={4}
      popupClass="rounded-lg border border-border bg-popover p-2 shadow-lg"
      contentClass="flex-col gap-2"
      headerClass="mb-2"
      itemClass="group grow active:opacity-70"
      renderItem={(item) => <CalendarCell item={item} />}
      timeClass="flex-row items-center justify-between border-t border-border px-1 pt-2"
      timeLabel={<Text class="text-xs text-muted-foreground">时间</Text>}
      timeFieldClass="flex-row items-center rounded-md border border-input bg-background px-1.5 py-0.5"
      segmentClass="rounded px-0.5 text-sm text-foreground focus:bg-primary focus:text-primary-foreground"
      separatorClass="text-sm text-muted-foreground"
      trigger={
        <View
          testID={props.testID}
          class="flex-row items-center gap-1.5 rounded-md bg-control px-3 py-1.5 active:opacity-70 disabled:opacity-40"
        >
          <Text
            class={`text-sm ${props.value ? "text-foreground" : "text-muted-foreground"}`}
            style={{ fontVariant: ["tabular-nums"] }}
          >
            {props.value
              ? formatRemind(new Date(props.value).toISOString()).text
              : (props.placeholder ?? "选提醒时间")}
          </Text>
          <Icon name="chevrons-up-down" size={11} strokeWidth={2.5} />
        </View>
      }
    />
  );
}
