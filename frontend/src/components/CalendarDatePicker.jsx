import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Calendar as CalendarIcon, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, X } from 'lucide-react';
import { getTodayDate, isValidYMDDate } from '../utils/date';

const MONTH_NAMES = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'
];

const WEEKDAYS = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];

const pad2 = (n) => String(n).padStart(2, '0');

const formatYMD = (year, monthIndex, day) => `${year}-${pad2(monthIndex + 1)}-${pad2(day)}`;

const parseYMDParts = (ymd) => {
    if (!isValidYMDDate(ymd)) return null;
    const [y, m, d] = ymd.split('-').map(Number);
    return { year: y, monthIndex: m - 1, day: d };
};

const formatDisplayDate = (ymd) => {
    const parts = parseYMDParts(ymd);
    if (!parts) return 'dd/mm/yyyy';
    return `${pad2(parts.day)}/${pad2(parts.monthIndex + 1)}/${parts.year}`;
};

const buildCalendarGrid = (viewYear, viewMonth) => {
    const firstWeekday = new Date(Date.UTC(viewYear, viewMonth, 1)).getUTCDay();
    const daysInCurrentMonth = new Date(Date.UTC(viewYear, viewMonth + 1, 0)).getUTCDate();
    const prevMonthYear = viewMonth === 0 ? viewYear - 1 : viewYear;
    const prevMonthIndex = viewMonth === 0 ? 11 : viewMonth - 1;
    const daysInPrevMonth = new Date(Date.UTC(prevMonthYear, prevMonthIndex + 1, 0)).getUTCDate();
    const nextMonthYear = viewMonth === 11 ? viewYear + 1 : viewYear;
    const nextMonthIndex = viewMonth === 11 ? 0 : viewMonth + 1;

    const cells = [];

    // Leading days from previous month
    for (let i = firstWeekday - 1; i >= 0; i -= 1) {
        const day = daysInPrevMonth - i;
        cells.push({
            year: prevMonthYear,
            monthIndex: prevMonthIndex,
            day,
            dateStr: formatYMD(prevMonthYear, prevMonthIndex, day),
            isCurrentMonth: false
        });
    }

    // Days in current month
    for (let day = 1; day <= daysInCurrentMonth; day += 1) {
        cells.push({
            year: viewYear,
            monthIndex: viewMonth,
            day,
            dateStr: formatYMD(viewYear, viewMonth, day),
            isCurrentMonth: true
        });
    }

    // Trailing days from next month to fill complete 6x7 (42 cells) grid
    const remaining = 42 - cells.length;
    for (let day = 1; day <= remaining; day += 1) {
        cells.push({
            year: nextMonthYear,
            monthIndex: nextMonthIndex,
            day,
            dateStr: formatYMD(nextMonthYear, nextMonthIndex, day),
            isCurrentMonth: false
        });
    }

    return cells;
};

/**
 * Reusable custom calendar date picker matching native calendar grid layout
 * with timezone-safe IST / integer YYYY-MM-DD date handling.
 */
const CalendarDatePicker = ({
    id = 'report-date',
    value,
    onChange,
    minYear = 2020,
    maxYear = 2035,
    maxDate = null,
    disableFuture = true,
    align = 'right',
    testIdPrefix = 'daily-rollcall-calendar'
}) => {
    const todayStr = getTodayDate();
    const effectiveMaxDate = maxDate || (disableFuture ? todayStr : null);
    const maxParts = useMemo(() => parseYMDParts(effectiveMaxDate), [effectiveMaxDate]);
    const initialAnchor = parseYMDParts(value) || parseYMDParts(todayStr) || { year: 2026, monthIndex: 11, day: 15 };

    const [isOpen, setIsOpen] = useState(false);
    const [showMonthYearPicker, setShowMonthYearPicker] = useState(false);
    const [viewYear, setViewYear] = useState(initialAnchor.year);
    const [viewMonth, setViewMonth] = useState(initialAnchor.monthIndex);

    const containerRef = useRef(null);

    // Keep calendar view synced when external value changes meaningfully
    useEffect(() => {
        const parsed = parseYMDParts(value);
        if (parsed) {
            setViewYear(parsed.year);
            setViewMonth(parsed.monthIndex);
        }
    }, [value]);

    // Close on outside click or Escape key
    useEffect(() => {
        if (!isOpen) return undefined;

        const handleOutsideClick = (event) => {
            if (containerRef.current && !containerRef.current.contains(event.target)) {
                setIsOpen(false);
                setShowMonthYearPicker(false);
            }
        };

        const handleKeyDown = (event) => {
            if (event.key === 'Escape') {
                setIsOpen(false);
                setShowMonthYearPicker(false);
            }
        };

        document.addEventListener('mousedown', handleOutsideClick);
        document.addEventListener('touchstart', handleOutsideClick);
        document.addEventListener('keydown', handleKeyDown);
        return () => {
            document.removeEventListener('mousedown', handleOutsideClick);
            document.removeEventListener('touchstart', handleOutsideClick);
            document.removeEventListener('keydown', handleKeyDown);
        };
    }, [isOpen]);

    const years = useMemo(() => {
        const effectiveMin = Math.min(minYear, viewYear);
        const capYear = maxParts ? Math.min(maxYear, maxParts.year) : maxYear;
        const effectiveMax = Math.max(capYear, viewYear);
        const list = [];
        for (let y = effectiveMin; y <= effectiveMax; y += 1) {
            list.push(y);
        }
        return list;
    }, [minYear, maxYear, maxParts, viewYear]);

    const isNextMonthDisabled = Boolean(
        maxParts &&
        (viewYear > maxParts.year || (viewYear === maxParts.year && viewMonth >= maxParts.monthIndex))
    );

    const cells = useMemo(() => buildCalendarGrid(viewYear, viewMonth), [viewYear, viewMonth]);

    const handleToggle = () => {
        if (!isOpen) {
            const anchor = parseYMDParts(value) || parseYMDParts(getTodayDate());
            if (anchor) {
                setViewYear(anchor.year);
                setViewMonth(anchor.monthIndex);
            }
            setShowMonthYearPicker(false);
        }
        setIsOpen((prev) => !prev);
    };

    const handlePrevMonth = () => {
        if (viewMonth === 0) {
            setViewYear((y) => y - 1);
            setViewMonth(11);
        } else {
            setViewMonth((m) => m - 1);
        }
    };

    const handleNextMonth = () => {
        if (isNextMonthDisabled) return;
        if (viewMonth === 11) {
            setViewYear((y) => y + 1);
            setViewMonth(0);
        } else {
            setViewMonth((m) => m + 1);
        }
    };

    const handleSelectDay = (cell) => {
        if (effectiveMaxDate && cell.dateStr > effectiveMaxDate) {
            return;
        }
        setViewYear(cell.year);
        setViewMonth(cell.monthIndex);
        setShowMonthYearPicker(false);
        setIsOpen(false);
        onChange(cell.dateStr);
    };

    const handleToday = () => {
        const currentToday = getTodayDate();
        const todayParts = parseYMDParts(currentToday);
        if (todayParts) {
            setViewYear(todayParts.year);
            setViewMonth(todayParts.monthIndex);
        }
        setShowMonthYearPicker(false);
        setIsOpen(false);
        onChange(currentToday);
    };

    const handleClear = () => {
        setShowMonthYearPicker(false);
        setIsOpen(false);
        onChange('');
    };

    const popoverAlignmentClass = align === 'left'
        ? 'left-0'
        : 'left-0 sm:left-auto sm:right-0';

    return (
        <div ref={containerRef} className="relative inline-block">
            <button
                id={id}
                type="button"
                data-testid={`${testIdPrefix}-trigger`}
                data-value={value || ''}
                aria-expanded={isOpen}
                aria-haspopup="dialog"
                onClick={handleToggle}
                className="inline-flex items-center justify-between gap-3 min-w-[155px] px-3.5 py-2 bg-slate-50 hover:bg-slate-100/80 border border-slate-200 rounded-xl text-xs font-bold text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 transition-colors cursor-pointer"
            >
                <span className={value ? 'text-slate-800 tabular-nums' : 'text-slate-400 font-semibold'}>
                    {formatDisplayDate(value)}
                </span>
                <CalendarIcon className="w-4 h-4 text-slate-500 shrink-0" />
            </button>

            {isOpen && (
                <div
                    role="dialog"
                    aria-label="Choose date"
                    data-testid={`${testIdPrefix}-popover`}
                    className={`absolute top-full mt-2 ${popoverAlignmentClass} w-[292px] max-w-[calc(100vw-2rem)] bg-white border border-slate-200 rounded-2xl shadow-xl shadow-slate-900/10 p-3.5 z-50 select-none`}
                >
                    {/* Header: Month, Year dropdown toggle + Prev / Next Month arrows */}
                    <div className="flex items-center justify-between gap-2 pb-2.5 mb-2 border-b border-slate-100">
                        <button
                            type="button"
                            data-testid={`${testIdPrefix}-month-year-toggle`}
                            onClick={() => setShowMonthYearPicker((prev) => !prev)}
                            className="inline-flex items-center gap-1.5 px-2 py-1 rounded-lg hover:bg-slate-100 text-sm font-bold text-slate-900 transition-colors cursor-pointer"
                            title="Select Month and Year"
                        >
                            <span>{MONTH_NAMES[viewMonth]}, {viewYear}</span>
                            {showMonthYearPicker ? (
                                <ChevronUp className="w-3.5 h-3.5 text-slate-500" />
                            ) : (
                                <ChevronDown className="w-3.5 h-3.5 text-slate-500" />
                            )}
                        </button>

                        <div className="flex items-center gap-1">
                            <button
                                type="button"
                                data-testid={`${testIdPrefix}-prev-month`}
                                aria-label="Previous Month"
                                onClick={handlePrevMonth}
                                className="p-1.5 rounded-lg text-slate-600 hover:text-slate-900 hover:bg-slate-100 transition-colors cursor-pointer"
                                title="Previous Month"
                            >
                                <ChevronLeft className="w-4 h-4" />
                            </button>
                            <button
                                type="button"
                                data-testid={`${testIdPrefix}-next-month`}
                                aria-label="Next Month"
                                disabled={isNextMonthDisabled}
                                onClick={handleNextMonth}
                                className={`p-1.5 rounded-lg transition-colors ${
                                    isNextMonthDisabled
                                        ? 'text-slate-300 cursor-not-allowed'
                                        : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100 cursor-pointer'
                                }`}
                                title={isNextMonthDisabled ? 'Future months blocked' : 'Next Month'}
                            >
                                <ChevronRight className="w-4 h-4" />
                            </button>
                        </div>
                    </div>

                    {/* Optional Month & Year Selector Panel */}
                    {showMonthYearPicker && (
                        <div
                            data-testid={`${testIdPrefix}-month-year-panel`}
                            className="mb-3 p-2.5 rounded-xl bg-slate-50 border border-slate-200 grid grid-cols-2 gap-2"
                        >
                            <div>
                                <label
                                    htmlFor={`${id}-month-select`}
                                    className="block text-[10px] font-extrabold text-slate-500 uppercase mb-1"
                                >
                                    Month
                                </label>
                                <select
                                    id={`${id}-month-select`}
                                    data-testid={`${testIdPrefix}-month-select`}
                                    value={viewMonth}
                                    onChange={(e) => {
                                        const nextM = Number(e.target.value);
                                        if (maxParts && viewYear === maxParts.year && nextM > maxParts.monthIndex) return;
                                        setViewMonth(nextM);
                                    }}
                                    className="w-full px-2 py-1.5 bg-white border border-slate-200 rounded-lg text-xs font-bold text-slate-800 focus:outline-none focus:border-blue-500"
                                >
                                    {MONTH_NAMES.map((name, idx) => {
                                        const isFutureMonth = Boolean(maxParts && viewYear === maxParts.year && idx > maxParts.monthIndex);
                                        return (
                                            <option key={name} value={idx} disabled={isFutureMonth}>
                                                {name}
                                            </option>
                                        );
                                    })}
                                </select>
                            </div>
                            <div>
                                <label
                                    htmlFor={`${id}-year-select`}
                                    className="block text-[10px] font-extrabold text-slate-500 uppercase mb-1"
                                >
                                    Year
                                </label>
                                <select
                                    id={`${id}-year-select`}
                                    data-testid={`${testIdPrefix}-year-select`}
                                    value={viewYear}
                                    onChange={(e) => {
                                        const nextY = Number(e.target.value);
                                        setViewYear(nextY);
                                        if (maxParts && nextY === maxParts.year && viewMonth > maxParts.monthIndex) {
                                            setViewMonth(maxParts.monthIndex);
                                        }
                                    }}
                                    className="w-full px-2 py-1.5 bg-white border border-slate-200 rounded-lg text-xs font-bold text-slate-800 focus:outline-none focus:border-blue-500"
                                >
                                    {years.map((y) => (
                                        <option key={y} value={y}>{y}</option>
                                    ))}
                                </select>
                            </div>
                        </div>
                    )}

                    {/* Weekday labels */}
                    <div
                        data-testid={`${testIdPrefix}-weekdays`}
                        className="grid grid-cols-7 gap-1 mb-1.5 text-center"
                    >
                        {WEEKDAYS.map((dayName) => (
                            <div
                                key={dayName}
                                className="h-7 flex items-center justify-center text-[11px] font-bold text-slate-600"
                            >
                                {dayName}
                            </div>
                        ))}
                    </div>

                    {/* 6x7 Date grid */}
                    <div
                        data-testid={`${testIdPrefix}-grid`}
                        className="grid grid-cols-7 gap-1"
                    >
                        {cells.map((cell) => {
                            const isSelected = Boolean(value && cell.dateStr === value);
                            const isToday = cell.dateStr === todayStr;
                            const isFutureDisabled = Boolean(effectiveMaxDate && cell.dateStr > effectiveMaxDate);

                            let buttonClass = 'h-9 w-full rounded-lg text-xs font-semibold flex items-center justify-center transition-all tabular-nums relative ';

                            if (isFutureDisabled) {
                                buttonClass += 'text-slate-300 cursor-not-allowed opacity-45 font-medium';
                            } else if (isSelected) {
                                buttonClass += isToday
                                    ? 'bg-blue-600 text-white font-bold ring-2 ring-blue-300 ring-offset-1 shadow-sm hover:bg-blue-700 cursor-pointer'
                                    : 'bg-blue-600 text-white font-bold shadow-sm hover:bg-blue-700 cursor-pointer';
                            } else if (isToday) {
                                buttonClass += 'bg-blue-50 text-blue-700 font-extrabold border-2 border-blue-500 hover:bg-blue-100 cursor-pointer';
                            } else if (!cell.isCurrentMonth) {
                                buttonClass += 'text-slate-300 hover:bg-slate-50 hover:text-slate-500 font-medium cursor-pointer';
                            } else {
                                buttonClass += 'text-slate-800 hover:bg-slate-100 font-semibold cursor-pointer';
                            }

                            return (
                                <button
                                    key={cell.dateStr}
                                    type="button"
                                    disabled={isFutureDisabled}
                                    data-testid={`${testIdPrefix}-day-${cell.dateStr}`}
                                    data-date={cell.dateStr}
                                    data-current-month={cell.isCurrentMonth ? 'true' : 'false'}
                                    data-disabled={isFutureDisabled ? 'true' : 'false'}
                                    data-selected={isSelected ? 'true' : 'false'}
                                    data-today={isToday ? 'true' : 'false'}
                                    aria-label={cell.dateStr}
                                    aria-disabled={isFutureDisabled}
                                    aria-pressed={isSelected}
                                    onClick={() => handleSelectDay(cell)}
                                    className={buttonClass}
                                    title={isFutureDisabled ? 'Future dates cannot be selected' : cell.dateStr}
                                >
                                    {cell.day}
                                </button>
                            );
                        })}
                    </div>

                    {/* Footer: Clear & Today */}
                    <div className="flex items-center justify-between pt-2.5 mt-2.5 border-t border-slate-100">
                        <button
                            type="button"
                            data-testid={`${testIdPrefix}-clear`}
                            onClick={handleClear}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-xs font-bold text-blue-600 hover:bg-blue-50 hover:text-blue-700 transition-colors cursor-pointer"
                        >
                            <X className="w-3 h-3" />
                            <span>Clear</span>
                        </button>

                        <button
                            type="button"
                            data-testid={`${testIdPrefix}-today`}
                            onClick={handleToday}
                            className="px-2.5 py-1 rounded-lg text-xs font-bold text-blue-600 hover:bg-blue-50 hover:text-blue-700 transition-colors cursor-pointer"
                        >
                            Today
                        </button>
                    </div>
                </div>
            )}
        </div>
    );
};

export default CalendarDatePicker;
